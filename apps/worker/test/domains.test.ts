// The domains consumer, its sweep and the TXT lookup (P6-06d, ADR 0086;
// owner ruling D3, DW3, DW8, DW13), over fakes:
// - the lookup's answer is unanimous or transient: present only if every
//   resolver sees the value, absent only if every resolver answers
//   definitively (NXDOMAIN, no data, or records without the value), any
//   other mix transient (sabotage S3: one resolver never suffices);
// - one resolver: records reduced by txtHasToken (exact, case-sensitive),
//   ENOTFOUND/ENODATA absent, every other error transient;
// - servers come from the config only; fewer than two refuse to build;
// - a domain that is not normalised again never reaches a resolver;
// - payloads are checked before anything runs (unrecoverable);
// - a manual check is check(scheduled = false); a release job release();
//   the sweep settles each due claim with correlation sweep.<id>, going
//   on past a failing one, then fails;
// - logs carry ids, outcomes and SQLSTATEs only: never the domain, the
//   token or a message (DW9);
// - the sweep is registered once on queue domains, every minute.
// Live, against Postgres, Valkey and a UDP test DNS server:
// domains.int.test.ts.
import { OUTBOX_TOPICS } from "@bricx/db/outbox";
import { recordValue } from "@bricx/db/domains";
import { UnrecoverableError } from "bullmq";
import { describe, expect, test } from "vitest";
import type { DomainChecker, DomainRef } from "../src/domains/check.js";
import {
  DOMAINS_CHECK,
  DOMAINS_LIMITER,
  DOMAINS_QUEUE,
  DOMAINS_RELEASE,
  DOMAINS_SWEEP,
  DOMAINS_SWEEP_EVERY_MS,
  DOMAINS_SWEEP_LIMIT,
  DOMAINS_SWEEP_SCHEDULER_ID,
  type DomainDeps,
  domainWorkerOptions,
  onDomainFailed,
  parseDomainJob,
  processDomainJob,
  scheduleDomainSweep,
} from "../src/domains/consumer.js";
import { dueDomainReader } from "../src/memberships/due.js";
import {
  DNS_TIMEOUT_MS,
  DNS_TRIES,
  askOne,
  combine,
  createTxtLookup,
  serverOf,
} from "../src/domains/resolver.js";

const ORG = "0199e1a0-0000-7000-8000-00000000d00a";
const USER = "0199e1a0-0000-7000-8000-00000000d001";
const D1 = "0199e1a0-0000-7000-8000-00000000d0a1";
const D2 = "0199e1a0-0000-7000-8000-00000000d0a2";
const OUTBOX = "0199e1a0-0000-7000-8000-00000000d0e1";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
const DOMAIN = "needle-domain.example.com";

type Logged = { level: string; msg: string; fields: Record<string, unknown> };
function recorder() {
  const lines: Logged[] = [];
  const at =
    (level: string) => (fields: Record<string, unknown>, msg: string) => {
      lines.push({ level, msg, fields });
    };
  return {
    lines,
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
}

const job = (
  name: string,
  payload: unknown,
  orgId: unknown = ORG,
  attemptsMade = 0,
) => ({
  name,
  data: { outboxId: OUTBOX, orgId, payload },
  attemptsMade,
  opts: { attempts: 5 },
});

const dnsError = (code: string) => Object.assign(new Error(code), { code });

describe("the TXT lookup (D3)", () => {
  test("combine(): unanimity or transient; one answer is never enough", () => {
    expect(combine(["present", "present"])).toBe("present");
    expect(combine(["absent", "absent"])).toBe("absent");
    expect(combine(["present", "absent"])).toBe("transient");
    expect(combine(["absent", "present"])).toBe("transient");
    expect(combine(["present", "transient"])).toBe("transient");
    expect(combine(["absent", "transient"])).toBe("transient");
    expect(combine(["transient", "transient"])).toBe("transient");
    expect(combine(["present"])).toBe("transient");
    expect(combine([])).toBe("transient");
    expect(combine(["present", "present", "absent"])).toBe("transient");
  });

  test("askOne(): exact record present; other records absent; NXDOMAIN and no data absent; anything else transient", async () => {
    const answer = (records: string[][]) => ({
      resolveTxt: () => Promise.resolve(records),
    });
    const failing = (error: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a broken resolver may reject with a non-Error
      resolveTxt: () => Promise.reject(error),
    });
    const name = `_bricx-verification.${DOMAIN}`;
    expect(await askOne(answer([[recordValue(TOKEN)]]), name, TOKEN)).toBe(
      "present",
    );
    expect(
      await askOne(answer([[recordValue(TOKEN).toLowerCase()]]), name, TOKEN),
    ).toBe("absent");
    expect(await askOne(answer([["v=spf1 -all"]]), name, TOKEN)).toBe("absent");
    expect(await askOne(answer([]), name, TOKEN)).toBe("absent");
    expect(await askOne(failing(dnsError("ENOTFOUND")), name, TOKEN)).toBe(
      "absent",
    );
    expect(await askOne(failing(dnsError("ENODATA")), name, TOKEN)).toBe(
      "absent",
    );
    for (const code of [
      "ETIMEOUT",
      "ESERVFAIL",
      "EREFUSED",
      "ECONNREFUSED",
      "EBADRESP",
    ]) {
      expect(await askOne(failing(dnsError(code)), name, TOKEN), code).toBe(
        "transient",
      );
    }
    expect(await askOne(failing("nope"), name, TOKEN)).toBe("transient");
    expect(await askOne(failing({ code: 7 }), name, TOKEN)).toBe("transient");
  });

  test("servers from the config only: a port only when it is not 53", () => {
    expect(serverOf({ address: "1.1.1.1", port: 53 })).toBe("1.1.1.1");
    expect(serverOf({ address: "127.0.0.2", port: 5353 })).toBe(
      "127.0.0.2:5353",
    );
    expect(serverOf({ address: "2001:db8::1", port: 53 })).toBe("2001:db8::1");
    expect(serverOf({ address: "::1", port: 5353 })).toBe("[::1]:5353");
    expect(DNS_TIMEOUT_MS).toBe(3_000);
    expect(DNS_TRIES).toBe(2);
  });

  test("fewer than two resolvers refuse to build; a domain that is not normalised never reaches a resolver (S5)", async () => {
    expect(() => createTxtLookup([{ address: "127.0.0.1", port: 53 }])).toThrow(
      RangeError,
    );
    // Port 9 on loopback: a query that went out would come back transient
    // only after the timeout; the refusal is immediate.
    const lookup = createTxtLookup([
      { address: "127.0.0.1", port: 9 },
      { address: "127.0.0.2", port: 9 },
    ]);
    const started = Date.now();
    for (const domain of [
      "127.0.0.1",
      "Example.com",
      "example.com.",
      "a_b.example.com",
      "gmail.com",
      "x.local",
      "",
    ]) {
      expect(await lookup.lookup(domain, TOKEN), domain).toBe("transient");
    }
    expect(Date.now() - started).toBeLessThan(DNS_TIMEOUT_MS);
  });
});

describe("domains consumer", () => {
  function fakeChecker(fail: ReadonlySet<string> = new Set()) {
    const calls: {
      kind: string;
      claim: DomainRef;
      scheduled?: boolean;
      correlation: string;
    }[] = [];
    const checker: DomainChecker = {
      check(claim, scheduled, correlation) {
        calls.push({ kind: "check", claim, scheduled, correlation });
        if (fail.has(claim.id)) {
          return Promise.reject(
            Object.assign(new Error(DOMAIN), { code: "40001" }),
          );
        }
        return Promise.resolve({ outcome: "pending", answer: "absent" });
      },
      release(claim, correlation) {
        calls.push({ kind: "release", claim, correlation });
        if (fail.has(claim.id)) return Promise.reject(new Error(DOMAIN));
        return Promise.resolve("released");
      },
    };
    return { checker, calls };
  }

  function depsWith(
    checker: DomainChecker,
    due: DomainDeps["due"] = { due: () => Promise.resolve([]) },
  ) {
    const logger = recorder();
    const deps: DomainDeps = { checker, due, logger };
    return { deps, logger };
  }

  test("the topics are registered on queue domains with ids only", () => {
    expect(OUTBOX_TOPICS[DOMAINS_CHECK]).toMatchObject({
      queue: DOMAINS_QUEUE,
      keys: ["domainId", "createdBy"],
    });
    expect(OUTBOX_TOPICS[DOMAINS_RELEASE]).toMatchObject({
      queue: DOMAINS_QUEUE,
      keys: ["domainId", "createdBy"],
    });
  });

  test("parseDomainJob(): exactly the two keys, UUIDs and the row's org", () => {
    expect(
      parseDomainJob(
        job(DOMAINS_CHECK, { domainId: D1, createdBy: USER }),
        DOMAINS_CHECK,
      ),
    ).toEqual({ id: D1, orgId: ORG, createdBy: USER });
    for (const bad of [
      job(DOMAINS_RELEASE, { domainId: D1, createdBy: USER }),
      job(DOMAINS_CHECK, { domainId: D1 }),
      job(DOMAINS_CHECK, { domainId: D1, createdBy: USER, domain: DOMAIN }),
      job(DOMAINS_CHECK, { domainId: "x", createdBy: USER }),
      job(DOMAINS_CHECK, { domainId: D1, createdBy: USER }, "x"),
      job(DOMAINS_CHECK, null),
      { name: DOMAINS_CHECK, data: null, attemptsMade: 0, opts: {} },
    ]) {
      expect(() => parseDomainJob(bad, DOMAINS_CHECK)).toThrow(
        UnrecoverableError,
      );
    }
    try {
      parseDomainJob(
        job(DOMAINS_CHECK, { domainId: DOMAIN, createdBy: USER }),
        DOMAINS_CHECK,
      );
    } catch (error) {
      expect(String(error)).not.toContain(DOMAIN);
    }
  });

  test("a manual check is never scheduled (DW13); a release is a release; ids only in the log", async () => {
    const { checker, calls } = fakeChecker();
    const { deps, logger } = depsWith(checker);
    await processDomainJob(
      job(DOMAINS_CHECK, { domainId: D1, createdBy: USER }),
      deps,
    );
    await processDomainJob(
      job(DOMAINS_RELEASE, { domainId: D2, createdBy: USER }),
      deps,
    );
    expect(calls).toEqual([
      {
        kind: "check",
        claim: { id: D1, orgId: ORG, createdBy: USER },
        scheduled: false,
        correlation: OUTBOX,
      },
      {
        kind: "release",
        claim: { id: D2, orgId: ORG, createdBy: USER },
        correlation: OUTBOX,
      },
    ]);
    expect(logger.lines.map((l) => l.msg)).toEqual([
      "domain.checked",
      "domain.release",
    ]);
    expect(logger.lines[0]?.fields).toMatchObject({
      domainId: D1,
      source: "manual",
      outcome: "pending",
      answer: "absent",
    });
  });

  test("the sweep settles every due claim (scheduled checks, releases), goes on past a failure, then fails", async () => {
    const { checker, calls } = fakeChecker(new Set([D1]));
    const D3 = "0199e1a0-0000-7000-8000-00000000d0a3";
    const due = {
      due: (limit: number) => {
        expect(limit).toBe(DOMAINS_SWEEP_LIMIT);
        return Promise.resolve([
          { id: D1, orgId: ORG, createdBy: USER, kind: "check" as const },
          { id: D2, orgId: ORG, createdBy: USER, kind: "release" as const },
          { id: D3, orgId: ORG, createdBy: USER, kind: "check" as const },
        ]);
      },
    };
    const { deps, logger } = depsWith(checker, due);
    await expect(
      processDomainJob(
        { name: DOMAINS_SWEEP, data: {}, attemptsMade: 0, opts: {} },
        deps,
      ),
    ).rejects.toThrow("domain sweep: 1 failed");
    expect(
      calls.map((c) => [c.kind, c.claim.id, c.scheduled, c.correlation]).sort(),
    ).toEqual(
      [
        ["check", D1, true, `sweep.${D1}`],
        ["check", D3, true, `sweep.${D3}`],
        ["release", D2, undefined, `sweep.${D2}`],
      ].sort(),
    );
    const failed = logger.lines.find(
      (l) => l.msg === "domain.sweep_item_failed",
    );
    expect(failed?.fields).toEqual({
      domainId: D1,
      kind: "check",
      sqlstate: "40001",
    });
    expect(logger.lines.at(-1)).toMatchObject({
      msg: "domain.sweep",
      fields: { due: 3, checked: 1, released: 1, failed: 1 },
    });
    expect(JSON.stringify(logger.lines)).not.toContain(DOMAIN);
  });

  test("an empty sweep logs at debug and succeeds", async () => {
    const { checker } = fakeChecker();
    const { deps, logger } = depsWith(checker);
    await processDomainJob(
      { name: DOMAINS_SWEEP, data: {}, attemptsMade: 0, opts: {} },
      deps,
    );
    expect(logger.lines).toEqual([
      {
        level: "debug",
        msg: "domain.sweep",
        fields: { due: 0, checked: 0, released: 0, failed: 0 },
      },
    ]);
  });

  test("the failed handler: ids, attempts, a SQLSTATE or code only (DW9)", () => {
    const logger = recorder();
    const error = Object.assign(new Error(`${DOMAIN} ${TOKEN}`), {
      code: "ETIMEOUT",
    });
    onDomainFailed(
      job(DOMAINS_CHECK, { domainId: D1, createdBy: USER }, ORG, 2),
      error,
      logger,
    );
    onDomainFailed(
      job(DOMAINS_RELEASE, { domainId: D1, createdBy: USER }, ORG, 5),
      error,
      logger,
    );
    onDomainFailed(
      job(DOMAINS_CHECK, { domainId: D1, createdBy: USER }),
      new UnrecoverableError("invalid"),
      logger,
    );
    onDomainFailed(
      { name: DOMAINS_SWEEP, data: {}, attemptsMade: 1, opts: {} },
      error,
      logger,
    );
    expect(logger.lines.map((l) => [l.level, l.msg])).toEqual([
      ["debug", "domain.retry"],
      ["error", "domain.job_failed"],
      ["error", "domain.rejected"],
      ["error", "domain.sweep_failed"],
    ]);
    expect(logger.lines[1]?.fields).toMatchObject({
      domainId: D1,
      code: "ETIMEOUT",
      attempts: 5,
    });
    const text = JSON.stringify(logger.lines);
    expect(text).not.toContain(DOMAIN);
    expect(text).not.toContain(TOKEN);
  });

  test("the queue's Worker: one job at a time, at most one a second, shared by checks, releases and the sweep (decision 2, DW8)", () => {
    expect(DOMAINS_LIMITER).toEqual({ max: 1, duration: 1_000 });
    expect(Object.isFrozen(DOMAINS_LIMITER)).toBe(true);
    const connection = {} as never;
    const options = domainWorkerOptions(connection);
    expect(options.connection).toBe(connection);
    expect(options.concurrency).toBe(1);
    expect(options.limiter).toEqual({ max: 1, duration: 1_000 });
    // One limiter per Worker, not per job name: every job of the queue counts.
    expect(
      domainWorkerOptions(connection, { max: 2, duration: 5_000 }).limiter,
    ).toEqual({ max: 2, duration: 5_000 });
  });

  test("the sweep is one scheduler on queue domains, every minute", async () => {
    const scheduled: unknown[] = [];
    await scheduleDomainSweep({
      schedule: (...args: unknown[]) => {
        scheduled.push(args);
        return Promise.resolve();
      },
    });
    expect(scheduled).toEqual([
      [DOMAINS_QUEUE, DOMAINS_SWEEP_SCHEDULER_ID, 60_000, DOMAINS_SWEEP],
    ]);
    expect(DOMAINS_SWEEP_EVERY_MS).toBe(60_000);
  });

  test("the due reader refuses a limit out of range before any transaction", async () => {
    const reader = dueDomainReader({
      withRelayTx: () => {
        throw new Error("no transaction expected");
      },
    });
    await expect(reader.due(0)).rejects.toThrow(RangeError);
    await expect(reader.due(101)).rejects.toThrow(RangeError);
    await expect(reader.due(1.5)).rejects.toThrow(RangeError);
  });
});
