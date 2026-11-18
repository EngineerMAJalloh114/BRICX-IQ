// The domains queue limiter (P6-06d, ADR 0086; architect decision 2,
// Done-when DW8), live: the real BullMQ Worker of createDomainConsumer on
// a real Valkey (@bricx/db-bootstrap/stack), with the checker and the due
// reader faked so only the queue is under test. The limiter is injected,
// so no assertion depends on wall-clock timing:
// - a window far longer than the test: after the first job, the rest stay
//   waiting (the queue is rate limited), whatever their name: checks,
//   releases and the sweep share the one limit;
// - a window of 1 ms: every job runs once, in the order it was added.
import {
  type StartedValkey,
  startValkey,
  waitFor,
} from "@bricx/db-bootstrap/stack";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { DomainChecker } from "../src/domains/check.js";
import {
  DOMAINS_CHECK,
  DOMAINS_QUEUE,
  DOMAINS_RELEASE,
  DOMAINS_SWEEP,
  type DomainConsumer,
  createDomainConsumer,
} from "../src/domains/consumer.js";
import { openConsumerValkey, openValkey } from "../src/relay/valkey.js";

const HOOK_MS = 300_000;
const ORG = "0199e1c0-0000-7000-8000-0000000000a1";
const USER = "0199e1c0-0000-7000-8000-0000000000b1";
const id = (n: number) =>
  `0199e1c0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
/** Longer than any run of this suite: after the first job, the window never ends. */
const NEVER = { max: 1, duration: 3_600_000 };

let valkey: StartedValkey;
let client: Redis;
let queue: Queue;
const consumers: DomainConsumer[] = [];
const connections: Redis[] = [];

const silent = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** A consumer whose checker and sweep record the order jobs ran in. */
function start(limiter: { max: number; duration: number }) {
  const ran: string[] = [];
  const checker: DomainChecker = {
    check: (claim) => {
      ran.push(`check:${claim.id}`);
      return Promise.resolve({ outcome: "pending", answer: "absent" });
    },
    release: (claim) => {
      ran.push(`release:${claim.id}`);
      return Promise.resolve("released");
    },
  };
  const due = {
    due: () => {
      ran.push("sweep");
      return Promise.resolve([]);
    },
  };
  const connection = openConsumerValkey({ reveal: () => valkey.url() });
  connections.push(connection);
  consumers.push(
    createDomainConsumer({
      connection,
      deps: { checker, due, logger: silent },
      limiter,
    }),
  );
  return ran;
}

const claimJob = (n: number) => ({
  orgId: ORG,
  payload: { domainId: id(n), createdBy: USER },
});

beforeAll(async () => {
  valkey = await startValkey();
  client = openValkey({ reveal: () => valkey.url() });
  queue = new Queue(DOMAINS_QUEUE, { connection: client });
}, HOOK_MS);

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.close()));
  for (const c of connections.splice(0)) c.disconnect();
  await queue.obliterate({ force: true });
  await queue.removeRateLimitKey();
});

afterAll(async () => {
  await queue.close();
  client.disconnect();
  await valkey.stop();
}, HOOK_MS);

describe("the domains queue limiter (decision 2, DW8)", () => {
  test("one job per window: after the first check, the other checks wait, rate limited; none runs", async () => {
    await queue.add(DOMAINS_CHECK, claimJob(1));
    await queue.add(DOMAINS_CHECK, claimJob(2));
    await queue.add(DOMAINS_CHECK, claimJob(3));
    const ran = start(NEVER);
    await waitFor("the first job completed", async () =>
      ((await queue.getJobCounts("completed")).completed ?? 0) >= 1
        ? true
        : undefined,
    );
    expect(await queue.getRateLimitTtl()).toBeGreaterThan(0);
    expect(
      await queue.getJobCounts("completed", "active", "wait", "failed"),
    ).toEqual({
      completed: 1,
      active: 0,
      wait: 2,
      failed: 0,
    });
    expect(ran).toEqual([`check:${id(1)}`]);
  });

  test("checks, releases and the sweep share the one limit: after a release, a check and the sweep both wait", async () => {
    await queue.add(DOMAINS_RELEASE, claimJob(4));
    await queue.add(DOMAINS_CHECK, claimJob(5));
    await queue.add(DOMAINS_SWEEP, {});
    const ran = start(NEVER);
    await waitFor("the first job completed", async () =>
      ((await queue.getJobCounts("completed")).completed ?? 0) >= 1
        ? true
        : undefined,
    );
    expect(await queue.getRateLimitTtl()).toBeGreaterThan(0);
    expect(
      await queue.getJobCounts("completed", "active", "wait", "failed"),
    ).toEqual({
      completed: 1,
      active: 0,
      wait: 2,
      failed: 0,
    });
    expect(ran).toEqual([`release:${id(4)}`]);
  });

  test("a 1 ms window: every job runs once, in the order it was added", async () => {
    await queue.add(DOMAINS_CHECK, claimJob(6));
    await queue.add(DOMAINS_RELEASE, claimJob(7));
    await queue.add(DOMAINS_SWEEP, {});
    await queue.add(DOMAINS_CHECK, claimJob(8));
    const ran = start({ max: 1, duration: 1 });
    await waitFor("every job completed", async () =>
      (await queue.getJobCounts("completed")).completed === 4
        ? true
        : undefined,
    );
    expect(ran).toEqual([
      `check:${id(6)}`,
      `release:${id(7)}`,
      "sweep",
      `check:${id(8)}`,
    ]);
    expect(
      await queue.getJobCounts("completed", "active", "wait", "failed"),
    ).toEqual({
      completed: 4,
      active: 0,
      wait: 0,
      failed: 0,
    });
  });
});
