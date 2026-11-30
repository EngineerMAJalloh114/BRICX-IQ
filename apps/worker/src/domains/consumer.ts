// The domains consumer and its sweep (P6-06d, ADR 0086; the P6-06b
// pattern of apps/worker/src/memberships/consumer.ts). A BullMQ Worker on
// queue `domains` takes three kinds of job:
// - domains.check {domainId, createdBy}: a manual check an administrator
//   asked for (check.ts, scheduled = false: never counts a failure).
// - domains.release {domainId, createdBy}: an ended claim's directory
//   release (check.ts; skipped while an open claim holds the domain).
// - domains.sweep, the worker's own job every minute (one BullMQ job
//   scheduler shared by every worker): app.domains_due() of every org
//   (the scheduled checks, expiries, re-checks and owed releases), each
//   settled in its own transaction, a few at a time, going on past a
//   failing one; the job fails when any did (the next run retries).
// Without DNS_RESOLVERS and DIRECTORY_DOMAIN_DATABASE_URL the consumer
// is not started (fail closed): claims stay pending and releases stay
// owed until it runs.
// A job's payload is checked (the two registered keys and the row's org;
// a bad one is unrecoverable). Logs carry ids, outcomes, counts and
// SQLSTATEs only: never the domain, the token or a message.
import { sqlstateOf } from "@bricx/db/database";
import { UnrecoverableError, Worker, type WorkerOptions } from "bullmq";
import type { Redis } from "ioredis";
import {
  type OutboxJob,
  field,
  outboxBackoff,
  outboxIdOf,
  payloadField,
} from "../outbox-job.js";
import type { Publisher } from "../relay/publisher.js";
import type { RelayLogger } from "../relay/relay.js";
import type { DueDomainReader } from "../memberships/due.js";
import {
  DOMAINS_RELEASE,
  type DomainChecker,
  type DomainRef,
} from "./check.js";

export const DOMAINS_QUEUE = "domains";
export const DOMAINS_CHECK = "domains.check";
export { DOMAINS_RELEASE };
export const DOMAINS_SWEEP = "domains.sweep";
export const DOMAINS_SWEEP_SCHEDULER_ID = DOMAINS_SWEEP;
export const DOMAINS_SWEEP_EVERY_MS = 60_000;
/** Claims one sweep reads (the next run takes the rest). */
export const DOMAINS_SWEEP_LIMIT = 50;
/** Claims one sweep settles at once (each lookup waits on the network). */
export const DOMAINS_SWEEP_CONCURRENCY = 5;
/**
 * The queue's rate limit (architect decision 2, DW8): at most one job a
 * second, one Worker-wide limit shared by checks, releases and the sweep
 * (a sweep is one job, whatever the claims it settles).
 */
export const DOMAINS_LIMITER: Readonly<{ max: number; duration: number }> =
  Object.freeze({ max: 1, duration: 1_000 });

export interface DomainDeps {
  readonly checker: DomainChecker;
  readonly due: DueDomainReader;
  readonly logger: RelayLogger;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A check or release job's claim, checked; anything else is unrecoverable. */
export function parseDomainJob(job: OutboxJob, name: string): DomainRef {
  const reject = () => new UnrecoverableError(`invalid ${name} job`);
  if (job.name !== name) throw reject();
  if (typeof job.data !== "object" || job.data === null) throw reject();
  const orgId = field(job.data, "orgId");
  const payload: unknown = Reflect.get(job.data, "payload");
  if (typeof payload !== "object" || payload === null) throw reject();
  if (Object.keys(payload).length !== 2) throw reject();
  const id = field(payload, "domainId");
  const createdBy = field(payload, "createdBy");
  if (
    orgId === undefined ||
    id === undefined ||
    createdBy === undefined ||
    !UUID.test(orgId) ||
    !UUID.test(id) ||
    !UUID.test(createdBy)
  ) {
    throw reject();
  }
  return { id, orgId, createdBy };
}

async function processCheck(job: OutboxJob, deps: DomainDeps): Promise<void> {
  const claim = parseDomainJob(job, DOMAINS_CHECK);
  const outboxId = outboxIdOf(job);
  const result = await deps.checker.check(claim, false, outboxId ?? claim.id);
  deps.logger.info(
    {
      outboxId,
      domainId: claim.id,
      orgId: claim.orgId,
      source: "manual",
      outcome: result.outcome,
      answer: result.answer ?? null,
    },
    "domain.checked",
  );
}

async function processRelease(job: OutboxJob, deps: DomainDeps): Promise<void> {
  const claim = parseDomainJob(job, DOMAINS_RELEASE);
  const outboxId = outboxIdOf(job);
  const outcome = await deps.checker.release(claim, outboxId ?? claim.id);
  deps.logger.info(
    { outboxId, domainId: claim.id, orgId: claim.orgId, outcome },
    "domain.release",
  );
}

/** One sweep: every due claim of every org, a few at a time. */
async function processSweep(deps: DomainDeps): Promise<void> {
  const due = await deps.due.due(DOMAINS_SWEEP_LIMIT);
  const counts = { due: due.length, checked: 0, released: 0, failed: 0 };
  let next = 0;
  const work = async () => {
    for (;;) {
      const item = due[next];
      next += 1;
      if (item === undefined) return;
      const claim: DomainRef = {
        id: item.id,
        orgId: item.orgId,
        createdBy: item.createdBy,
      };
      try {
        if (item.kind === "release") {
          const outcome = await deps.checker.release(claim, `sweep.${item.id}`);
          counts.released += 1;
          deps.logger.info(
            { domainId: item.id, orgId: item.orgId, source: "sweep", outcome },
            "domain.release",
          );
        } else {
          const result = await deps.checker.check(
            claim,
            true,
            `sweep.${item.id}`,
          );
          counts.checked += 1;
          deps.logger.info(
            {
              domainId: item.id,
              orgId: item.orgId,
              source: "sweep",
              outcome: result.outcome,
              answer: result.answer ?? null,
            },
            "domain.checked",
          );
        }
      } catch (error) {
        counts.failed += 1;
        deps.logger.warn(
          { domainId: item.id, kind: item.kind, sqlstate: sqlstateOf(error) },
          "domain.sweep_item_failed",
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: DOMAINS_SWEEP_CONCURRENCY }, () => work()),
  );
  if (due.length === 0) deps.logger.debug(counts, "domain.sweep");
  else deps.logger.info(counts, "domain.sweep");
  if (counts.failed > 0) {
    throw new Error(`domain sweep: ${String(counts.failed)} failed`);
  }
}

/** One job of queue `domains`. */
export async function processDomainJob(
  job: OutboxJob,
  deps: DomainDeps,
): Promise<void> {
  if (job.name === DOMAINS_SWEEP) return processSweep(deps);
  if (job.name === DOMAINS_RELEASE) return processRelease(job, deps);
  return processCheck(job, deps);
}

/** BullMQ's `failed` event: ids, attempts and a SQLSTATE only. */
export function onDomainFailed(
  job: OutboxJob | undefined,
  error: unknown,
  logger: RelayLogger,
): void {
  if (job?.name === DOMAINS_SWEEP) {
    logger.error({ attempts: job.attemptsMade }, "domain.sweep_failed");
    return;
  }
  const outboxId = outboxIdOf(job);
  if (error instanceof UnrecoverableError) {
    logger.error({ outboxId }, "domain.rejected");
    return;
  }
  const domainId = payloadField(job, "domainId");
  const sqlstate = sqlstateOf(error);
  const attemptsMade = job?.attemptsMade;
  const allowed = job?.opts.attempts ?? 1;
  const code: unknown =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "code")
      : undefined;
  const fields = {
    outboxId,
    domainId,
    name: job?.name,
    sqlstate,
    code: typeof code === "string" ? code : undefined,
  };
  if (attemptsMade !== undefined && attemptsMade < allowed) {
    logger.debug({ ...fields, attempt: attemptsMade }, "domain.retry");
    return;
  }
  logger.error({ ...fields, attempts: attemptsMade }, "domain.job_failed");
}

/** Registers the sweep: one job scheduler on queue `domains`, every minute. */
export function scheduleDomainSweep(
  publisher: Pick<Publisher, "schedule">,
): Promise<void> {
  return publisher.schedule(
    DOMAINS_QUEUE,
    DOMAINS_SWEEP_SCHEDULER_ID,
    DOMAINS_SWEEP_EVERY_MS,
    DOMAINS_SWEEP,
  );
}

export interface DomainConsumerOptions {
  /** A dedicated connection (BullMQ blocks on it): maxRetriesPerRequest null. */
  readonly connection: Redis;
  readonly deps: DomainDeps;
  /** DOMAINS_LIMITER unless a test injects another. */
  readonly limiter?: { readonly max: number; readonly duration: number };
}

/** The Worker's options: one job at a time, under the queue's limiter. */
export function domainWorkerOptions(
  connection: Redis,
  limiter: {
    readonly max: number;
    readonly duration: number;
  } = DOMAINS_LIMITER,
): WorkerOptions {
  return {
    connection,
    concurrency: 1,
    limiter: { max: limiter.max, duration: limiter.duration },
    settings: {
      backoffStrategy: (attemptsMade, type, error, job) =>
        outboxBackoff(attemptsMade, type, error, job),
    },
  };
}

export interface DomainConsumer {
  close(): Promise<void>;
}

/** A running BullMQ Worker on queue `domains`. */
export function createDomainConsumer(
  options: DomainConsumerOptions,
): DomainConsumer {
  const { connection, deps } = options;
  const worker = new Worker(
    DOMAINS_QUEUE,
    (job) => processDomainJob(job, deps),
    domainWorkerOptions(connection, options.limiter),
  );
  worker.on("failed", (job, error) => {
    onDomainFailed(job, error, deps.logger);
  });
  worker.on("error", () => {
    deps.logger.warn({}, "domain.consumer_error");
  });
  return { close: () => worker.close() };
}
