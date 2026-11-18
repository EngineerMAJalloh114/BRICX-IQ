// The domain checker's state machine (P6-06d, ADR 0086; owner rulings D4,
// D5, DW13, DW14; conditions 1-3), over an in-memory claim: the SQL
// statements of @bricx/db/domains, the audit and the outbox are faked here
// and proven live in domains.int.test.ts. Covered:
// - a missing claim; a scheduled check that is not due (no lookup);
// - pending: present -> claim_domain() then verified (claimed or
//   already_yours), held_elsewhere -> failed with no release owed (D5);
//   expired by the database clock -> failed/expired without a lookup,
//   release owed; absent -> the next slot, at least a second ahead and
//   never past the expiry; a manual check moves no schedule (DW13);
// - verified: present clears failures; a manual check never counts;
//   absent at scheduled re-checks counts, and releases only at 3 failures
//   spanning 14 days (D4); transient retries in an hour, counting nothing;
// - races: a claim ended while the lookup ran queues a release once
//   (condition 2, DW14); a claim gone is missing; an end that lost the
//   race writes nothing;
// - release(): nothing unless owed; skipped while an open claim of the
//   org holds the domain (condition 3); released audits
//   org.domain.directory_released; not_held audits nothing.
import type { ClaimRow } from "@bricx/db/domains";
import type * as Domains from "@bricx/db/domains";
import { DOMAIN_SCHEDULE } from "@bricx/config/domains";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { type DomainRef, createDomainChecker } from "../src/domains/check.js";
import type { LookupAnswer } from "../src/domains/resolver.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ORG = "0199e1a0-0000-7000-8000-00000000c00a";
const USER = "0199e1a0-0000-7000-8000-00000000c001";
const ID = "0199e1a0-0000-7000-8000-00000000c0a1";
const DOMAIN = "check.example.com";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
const T0 = Date.UTC(2026, 10, 16, 9, 0, 0);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface World {
  row: Mutable<ClaimRow> | undefined;
  /** What the second (locked) read returns instead, once. */
  swap: ((row: Mutable<ClaimRow>) => Mutable<ClaimRow> | undefined) | undefined;
  openElsewhere: boolean;
  endLoses: boolean;
  /** What databaseClockMs() answers; the locked row's nowMs when unset. */
  clockMs: number | undefined;
  calls: string[];
  audits: { action: string; before?: unknown; after?: unknown }[];
  outbox: { topic: string; payload: unknown }[];
}

const world = vi.hoisted((): { value: World } => ({
  value: undefined as unknown as World,
}));

vi.mock("@bricx/db/domains", async (importOriginal) => {
  const real = await importOriginal<typeof Domains>();
  const w = () => world.value;
  return {
    ...real,
    lockClaimKey: (_tx: unknown, orgId: string, domain: string) => {
      w().calls.push(`lock:${orgId}:${domain}`);
      return Promise.resolve();
    },
    readClaim: (_tx: unknown, id: string, lock: boolean) => {
      w().calls.push(`read:${String(lock)}`);
      const current = w().row;
      if (current === undefined || current.id !== id) {
        return Promise.resolve(undefined);
      }
      if (lock && w().swap !== undefined) {
        const swap = w().swap;
        w().swap = undefined;
        w().row = swap?.(current);
        return Promise.resolve(
          w().row === undefined ? undefined : { ...w().row },
        );
      }
      return Promise.resolve({ ...current });
    },
    openClaimExists: () => Promise.resolve(w().openElsewhere),
    databaseClockMs: () => {
      w().calls.push("clock");
      const row = w().row;
      const clock = w().clockMs ?? row?.nowMs ?? T0;
      // Time has reached the clock: a later transaction's now() sees it.
      if (row !== undefined) row.nowMs = Math.max(row.nowMs, clock);
      return Promise.resolve(clock);
    },
    recordCheck: (
      _tx: unknown,
      _id: string,
      fields: {
        scheduledChecks: number;
        nextCheckAtMs: number;
        failedChecks: number;
        firstFailedAtMs: number | null;
      },
    ) => {
      w().calls.push("recordCheck");
      const row = w().row;
      if (row !== undefined) Object.assign(row, fields);
      return Promise.resolve();
    },
    verifyClaim: (
      _tx: unknown,
      _id: string,
      fields: { scheduledChecks: number; nextCheckAtMs: number },
    ) => {
      w().calls.push("verifyClaim");
      const row = w().row;
      if (row !== undefined) {
        Object.assign(row, fields, {
          status: "verified",
          verifiedAtMs: row.nowMs,
          failedChecks: 0,
          firstFailedAtMs: null,
        });
      }
      return Promise.resolve();
    },
    endClaim: (
      _tx: unknown,
      _id: string,
      fields: {
        status: ClaimRow["status"];
        endReason: ClaimRow["endReason"];
        releasePending: boolean;
      },
    ) => {
      w().calls.push(`endClaim:${fields.status}`);
      if (w().endLoses) return Promise.resolve(false);
      const row = w().row;
      if (row !== undefined) {
        row.status = fields.status;
        row.endReason = fields.endReason;
        row.releasePending = fields.releasePending;
      }
      return Promise.resolve(true);
    },
    setReleasePending: (_tx: unknown, _id: string, value: boolean) => {
      w().calls.push(`setReleasePending:${String(value)}`);
      const row = w().row;
      if (row !== undefined) row.releasePending = value;
      return Promise.resolve();
    },
  };
});

vi.mock("@bricx/db/audit", () => ({
  recordAuditEvent: (
    _tx: unknown,
    _options: unknown,
    event: { action: string; before?: unknown; after?: unknown },
  ) => {
    world.value.audits.push({
      action: event.action,
      before: event.before,
      after: event.after,
    });
    return Promise.resolve("audit-id");
  },
}));

vi.mock("@bricx/db/outbox", () => ({
  insertOutbox: (_tx: unknown, topic: string, payload: unknown) => {
    world.value.outbox.push({ topic, payload });
    return Promise.resolve("outbox-id");
  },
}));

function claim(overrides: Partial<ClaimRow> = {}): Mutable<ClaimRow> {
  return {
    id: ID,
    orgId: ORG,
    domain: DOMAIN,
    token: TOKEN,
    status: "pending",
    endReason: null,
    createdBy: USER,
    createdAtMs: T0,
    expiresAtMs: T0 + 7 * DAY,
    nextCheckAtMs: T0 + MINUTE,
    lastCheckedAtMs: null,
    scheduledChecks: 0,
    failedChecks: 0,
    firstFailedAtMs: null,
    verifiedAtMs: null,
    releasePending: false,
    nowMs: T0 + MINUTE,
    ...overrides,
  };
}

const REF: DomainRef = { id: ID, orgId: ORG, createdBy: USER };

function rig(answer: LookupAnswer = "present") {
  const lookups: [string, string][] = [];
  const directory = {
    claims: [] as [string, string][],
    releases: [] as [string, string][],
    claimAnswer: "claimed" as "claimed" | "already_yours" | "held_elsewhere",
    releaseAnswer: "released" as "released" | "not_held",
    claimDomain(domain: string, orgId: string) {
      world.value.calls.push("claimDomain");
      this.claims.push([domain, orgId]);
      return Promise.resolve(this.claimAnswer);
    },
    releaseDomain(domain: string, orgId: string) {
      this.releases.push([domain, orgId]);
      return Promise.resolve(this.releaseAnswer);
    },
  };
  const contexts: unknown[] = [];
  let n = 0;
  const checker = createDomainChecker({
    database: {
      withTx: <T>(context: unknown, fn: (tx: never) => Promise<T>) => {
        contexts.push(context);
        return fn(undefined as never);
      },
    },
    directory: {
      claimDomain: (d, o) => directory.claimDomain(d, o),
      releaseDomain: (d, o) => directory.releaseDomain(d, o),
    },
    lookup: {
      lookup: (domain, token) => {
        lookups.push([domain, token]);
        return Promise.resolve(answer);
      },
    },
    schedule: DOMAIN_SCHEDULE,
    clock: { now: () => T0 },
    ids: {
      next: () => {
        n += 1;
        return `0199e1a0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
      },
    },
  });
  return { checker, directory, lookups, contexts };
}

beforeEach(() => {
  world.value = {
    row: undefined,
    swap: undefined,
    openElsewhere: false,
    endLoses: false,
    clockMs: undefined,
    calls: [],
    audits: [],
    outbox: [],
  };
});

const RELEASE_ROW = {
  topic: "domains.release",
  payload: { domainId: ID, createdBy: USER },
};

describe("check(): pending claims", () => {
  test("a missing claim is missing; nothing is looked up", async () => {
    const { checker, lookups } = rig();
    expect(await checker.check(REF, true, "c")).toEqual({ outcome: "missing" });
    expect(lookups).toEqual([]);
  });

  test("runs as the claim's author in its org, under the (org, domain) lock, re-reading FOR UPDATE", async () => {
    world.value.row = claim();
    const { checker, contexts } = rig("absent");
    await checker.check(REF, true, "c");
    expect(contexts).toEqual([
      { orgId: ORG, userId: USER, projectIds: [] },
      { orgId: ORG, userId: USER, projectIds: [] },
    ]);
    expect(world.value.calls.slice(0, 3)).toEqual([
      "read:false",
      `lock:${ORG}:${DOMAIN}`,
      "read:true",
    ]);
  });

  test.each(["claimed", "already_yours"] as const)(
    "present, directory %s: verified, re-check in 7 days, audited",
    async (claimAnswer) => {
      world.value.row = claim({ scheduledChecks: 2 });
      const { checker, directory, lookups } = rig("present");
      directory.claimAnswer = claimAnswer;
      expect(await checker.check(REF, true, "c")).toEqual({
        outcome: "verified",
        answer: "present",
      });
      expect(lookups).toEqual([[DOMAIN, TOKEN]]);
      expect(directory.claims).toEqual([[DOMAIN, ORG]]);
      expect(world.value.row).toMatchObject({
        status: "verified",
        scheduledChecks: 3,
        nextCheckAtMs: T0 + MINUTE + 7 * DAY,
      });
      expect(world.value.audits).toEqual([
        {
          action: "org.domain.verified",
          before: { status: "pending", domain: DOMAIN },
          after: { status: "verified", domain: DOMAIN },
        },
      ]);
      expect(world.value.outbox).toEqual([]);
    },
  );

  test("a manual present check verifies without counting a scheduled check", async () => {
    world.value.row = claim({ scheduledChecks: 2, nextCheckAtMs: T0 + HOUR });
    const { checker } = rig("present");
    expect((await checker.check(REF, false, "c")).outcome).toBe("verified");
    expect(world.value.row.scheduledChecks).toBe(2);
  });

  test("present but held elsewhere: failed/held_elsewhere, no release owed, no org named (D5)", async () => {
    world.value.row = claim();
    const { checker, directory } = rig("present");
    directory.claimAnswer = "held_elsewhere";
    expect((await checker.check(REF, true, "c")).outcome).toBe(
      "held_elsewhere",
    );
    expect(world.value.row).toMatchObject({
      status: "failed",
      endReason: "held_elsewhere",
      releasePending: false,
    });
    expect(world.value.audits).toEqual([
      {
        action: "org.domain.failed",
        before: { status: "pending", domain: DOMAIN },
        after: { status: "failed", domain: DOMAIN, reason: "held_elsewhere" },
      },
    ]);
    expect(world.value.outbox).toEqual([]);
  });

  test("expired by the database clock: failed/expired with no lookup, a release owed and queued", async () => {
    world.value.row = claim({ nowMs: T0 + 7 * DAY });
    const { checker, lookups, directory } = rig("present");
    expect(await checker.check(REF, true, "c")).toEqual({ outcome: "expired" });
    expect(lookups).toEqual([]);
    expect(directory.claims).toEqual([]);
    expect(world.value.row).toMatchObject({
      status: "failed",
      endReason: "expired",
      releasePending: true,
    });
    expect(world.value.audits.map((a) => a.action)).toEqual([
      "org.domain.failed",
    ]);
    expect(world.value.outbox).toEqual([RELEASE_ROW]);
  });

  test("a claim that expires while the lookup runs ends expired, never verified", async () => {
    world.value.row = claim();
    world.value.swap = (row) => ({ ...row, nowMs: row.expiresAtMs });
    const { checker, directory } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("expired");
    expect(directory.claims).toEqual([]);
  });

  test("absent at a scheduled check: the next slot, counted", async () => {
    world.value.row = claim({ scheduledChecks: 0 });
    const { checker } = rig("absent");
    expect(await checker.check(REF, true, "c")).toEqual({
      outcome: "pending",
      answer: "absent",
    });
    expect(world.value.row).toMatchObject({
      status: "pending",
      scheduledChecks: 1,
      nextCheckAtMs: T0 + 5 * MINUTE,
      failedChecks: 0,
    });
  });

  test("the next slot is at least a second ahead and never past the expiry", async () => {
    world.value.row = claim({ scheduledChecks: 0, nowMs: T0 + 10 * MINUTE });
    world.value.row.nextCheckAtMs = T0 + MINUTE;
    const { checker } = rig("transient");
    await checker.check(REF, true, "c");
    expect(world.value.row.nextCheckAtMs).toBe(T0 + 10 * MINUTE + 1_000);
    world.value.row = claim({
      scheduledChecks: 40,
      nextCheckAtMs: T0 + 7 * DAY - 500,
      nowMs: T0 + 7 * DAY - 500,
    });
    await checker.check(REF, true, "c");
    expect(world.value.row.nextCheckAtMs).toBe(T0 + 7 * DAY);
  });

  test("a manual absent check moves no schedule and counts nothing (DW13)", async () => {
    world.value.row = claim({ scheduledChecks: 3, nextCheckAtMs: T0 + HOUR });
    const { checker } = rig("absent");
    expect((await checker.check(REF, false, "c")).outcome).toBe("pending");
    expect(world.value.row).toMatchObject({
      scheduledChecks: 3,
      nextCheckAtMs: T0 + HOUR,
    });
  });

  test("a manual check of a claim with no next check keeps the database clock", async () => {
    world.value.row = claim({ nextCheckAtMs: null });
    const { checker } = rig("absent");
    await checker.check(REF, false, "c");
    expect(world.value.row.nextCheckAtMs).toBe(T0 + MINUTE);
  });

  test.each([
    ["not reached", T0 + HOUR],
    ["unset", null],
  ])(
    "a scheduled check whose next check is %s is skipped with no lookup",
    async (_what, next) => {
      world.value.row = claim({ nextCheckAtMs: next });
      const { checker, lookups } = rig("present");
      expect(await checker.check(REF, true, "c")).toEqual({
        outcome: "skipped",
      });
      expect(lookups).toEqual([]);
      expect(world.value.calls).not.toContain("recordCheck");
    },
  );

  test("a check another run already settled while the lookup ran is skipped", async () => {
    world.value.row = claim();
    world.value.swap = (row) => ({ ...row, nextCheckAtMs: T0 + HOUR });
    const { checker, directory } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("skipped");
    expect(directory.claims).toEqual([]);
  });
});

describe("check(): the claim step at the database clock (decision 1, DW7)", () => {
  test("the clock is read after the (org, domain) lock and the FOR UPDATE re-read, before claim_domain()", async () => {
    world.value.row = claim();
    const { checker } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("verified");
    expect(world.value.calls.slice(0, 5)).toEqual([
      "read:false",
      `lock:${ORG}:${DOMAIN}`,
      "read:true",
      "clock",
      "claimDomain",
    ]);
  });

  test("the clock at expires_at exactly (== now): expired, claim_domain() never runs, a release owed", async () => {
    world.value.row = claim();
    world.value.clockMs = T0 + 7 * DAY;
    const { checker, directory } = rig("present");
    expect(await checker.check(REF, true, "c")).toEqual({
      outcome: "expired",
      answer: "present",
    });
    expect(directory.claims).toEqual([]);
    expect(world.value.calls).not.toContain("claimDomain");
    // The transaction that saw the crossing wrote nothing (guard P606E
    // judges by its start); a second one, begun after expires_at, ended it.
    expect(world.value.calls.filter((c) => c === "read:true")).toHaveLength(2);
    expect(world.value.calls.filter((c) => c.startsWith("endClaim"))).toEqual([
      "endClaim:failed",
    ]);
    expect(world.value.row).toMatchObject({
      status: "failed",
      endReason: "expired",
      releasePending: true,
    });
    expect(world.value.outbox).toEqual([RELEASE_ROW]);
  });

  test("one tick (1 ms) before expires_at: a claim open at the clock read completes, scheduled from that clock", async () => {
    world.value.row = claim();
    world.value.clockMs = T0 + 7 * DAY - 1;
    const { checker, directory } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("verified");
    expect(directory.claims).toEqual([[DOMAIN, ORG]]);
    expect(world.value.row).toMatchObject({
      status: "verified",
      nextCheckAtMs: T0 + 7 * DAY - 1 + 7 * DAY,
    });
  });
});

describe("check(): verified claims (D4, DW13)", () => {
  const verified = (overrides: Partial<ClaimRow> = {}) =>
    claim({
      status: "verified",
      verifiedAtMs: T0,
      nextCheckAtMs: T0 + 7 * DAY,
      nowMs: T0 + 7 * DAY,
      scheduledChecks: 5,
      ...overrides,
    });

  test("present at a scheduled re-check clears failures; re-check in 7 days", async () => {
    world.value.row = verified({ failedChecks: 2, firstFailedAtMs: T0 });
    const { checker, directory } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("rechecked");
    expect(directory.claims).toEqual([]);
    expect(world.value.row).toMatchObject({
      status: "verified",
      scheduledChecks: 6,
      nextCheckAtMs: T0 + 14 * DAY,
      failedChecks: 0,
      firstFailedAtMs: null,
    });
  });

  test("a manual present check clears failures but keeps the schedule", async () => {
    world.value.row = verified({
      failedChecks: 2,
      firstFailedAtMs: T0,
      nextCheckAtMs: T0 + 9 * DAY,
    });
    const { checker } = rig("present");
    await checker.check(REF, false, "c");
    expect(world.value.row).toMatchObject({
      scheduledChecks: 5,
      nextCheckAtMs: T0 + 9 * DAY,
      failedChecks: 0,
    });
    world.value.row = verified({ nextCheckAtMs: null });
    await checker.check(REF, false, "c");
    expect(world.value.row.nextCheckAtMs).toBe(T0 + 14 * DAY);
  });

  test.each(["absent", "transient"] as const)(
    "a manual %s check never adds a failure (DW13)",
    async (answer) => {
      world.value.row = verified({ failedChecks: 2, firstFailedAtMs: T0 });
      const { checker } = rig(answer);
      expect((await checker.check(REF, false, "c")).outcome).toBe("rechecked");
      expect(world.value.row).toMatchObject({
        status: "verified",
        scheduledChecks: 5,
        failedChecks: 2,
        firstFailedAtMs: T0,
        nextCheckAtMs: T0 + 7 * DAY,
      });
      world.value.row = verified({ nextCheckAtMs: null });
      await checker.check(REF, false, "c");
      expect(world.value.row.nextCheckAtMs).toBe(T0 + 14 * DAY);
    },
  );

  test("absent at scheduled re-checks: counted from the first failure", async () => {
    world.value.row = verified();
    const { checker } = rig("absent");
    expect((await checker.check(REF, true, "c")).outcome).toBe("failed");
    expect(world.value.row).toMatchObject({
      status: "verified",
      failedChecks: 1,
      firstFailedAtMs: T0 + 7 * DAY,
      nextCheckAtMs: T0 + 14 * DAY,
      scheduledChecks: 6,
    });
  });

  test("3 failures under 14 days keep the domain; 3 spanning 14 days release it (D4)", async () => {
    world.value.row = verified({
      failedChecks: 2,
      firstFailedAtMs: T0 + 7 * DAY - 13 * DAY,
    });
    const { checker } = rig("absent");
    expect((await checker.check(REF, true, "c")).outcome).toBe("failed");
    expect(world.value.row).toMatchObject({
      status: "verified",
      failedChecks: 3,
    });
    world.value.row = verified({
      failedChecks: 1,
      firstFailedAtMs: T0 + 7 * DAY - 30 * DAY,
    });
    expect((await checker.check(REF, true, "c")).outcome).toBe("failed");
    expect(world.value.row).toMatchObject({
      status: "verified",
      failedChecks: 2,
    });
    world.value.row = verified({
      failedChecks: 2,
      firstFailedAtMs: T0 + 7 * DAY - 14 * DAY,
    });
    expect((await checker.check(REF, true, "c")).outcome).toBe("released");
    expect(world.value.row).toMatchObject({
      status: "released",
      endReason: "reverification_failed",
      releasePending: true,
    });
    expect(world.value.audits).toEqual([
      {
        action: "org.domain.released",
        before: { status: "verified", domain: DOMAIN },
        after: {
          status: "released",
          domain: DOMAIN,
          reason: "reverification_failed",
        },
      },
    ]);
    expect(world.value.outbox).toEqual([RELEASE_ROW]);
  });

  test("transient at a scheduled re-check: retry in an hour, nothing counted", async () => {
    world.value.row = verified({ failedChecks: 1, firstFailedAtMs: T0 });
    const { checker } = rig("transient");
    expect((await checker.check(REF, true, "c")).outcome).toBe("rechecked");
    expect(world.value.row).toMatchObject({
      failedChecks: 1,
      firstFailedAtMs: T0,
      nextCheckAtMs: T0 + 7 * DAY + HOUR,
      scheduledChecks: 6,
    });
  });
});

describe("check(): races (DW14, condition 2)", () => {
  test("a claim removed while the lookup ran queues one release and is never verified", async () => {
    world.value.row = claim();
    world.value.swap = (row) => ({
      ...row,
      status: "removed",
      endReason: "removed_by_admin",
    });
    const { checker, directory } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe(
      "release_queued",
    );
    expect(directory.claims).toEqual([]);
    expect(world.value.row.releasePending).toBe(true);
    expect(world.value.outbox).toEqual([RELEASE_ROW]);
    expect(world.value.audits).toEqual([]);
  });

  test("an ended claim with a release already owed is skipped; none owed queues one; no lookup", async () => {
    world.value.row = claim({ status: "removed", releasePending: true });
    const { checker, lookups } = rig("present");
    expect((await checker.check(REF, true, "c")).outcome).toBe("skipped");
    expect(world.value.outbox).toEqual([]);
    world.value.row = claim({ status: "failed", releasePending: false });
    expect((await checker.check(REF, false, "c")).outcome).toBe(
      "release_queued",
    );
    expect(world.value.outbox).toEqual([RELEASE_ROW]);
    expect(lookups).toEqual([]);
  });

  test("a claim deleted while the lookup ran is missing", async () => {
    world.value.row = claim();
    world.value.swap = () => undefined;
    const { checker } = rig("absent");
    expect(await checker.check(REF, true, "c")).toEqual({
      outcome: "missing",
      answer: "absent",
    });
  });

  test("an end that lost the race writes no audit and no release", async () => {
    world.value.row = claim({ nowMs: T0 + 7 * DAY });
    world.value.endLoses = true;
    const { checker } = rig("absent");
    expect((await checker.check(REF, true, "c")).outcome).toBe("expired");
    expect(world.value.audits).toEqual([]);
    expect(world.value.outbox).toEqual([]);
  });
});

describe("release() (condition 3)", () => {
  const ended = (overrides: Partial<ClaimRow> = {}) =>
    claim({
      status: "removed",
      endReason: "removed_by_admin",
      releasePending: true,
      ...overrides,
    });

  test("a missing claim is missing", async () => {
    const { checker, directory } = rig();
    expect(await checker.release(REF, "c")).toBe("missing");
    world.value.row = ended();
    world.value.swap = () => undefined;
    expect(await checker.release(REF, "c")).toBe("missing");
    expect(directory.releases).toEqual([]);
  });

  test.each([
    ["an open claim", { status: "verified" as const, releasePending: true }],
    ["no release owed", { releasePending: false }],
  ])("%s: none, the directory untouched", async (_what, overrides) => {
    world.value.row = ended(overrides);
    const { checker, directory } = rig();
    expect(await checker.release(REF, "c")).toBe("none");
    expect(directory.releases).toEqual([]);
  });

  test("an open claim of the org holds the domain: skipped, the debt cleared, the directory untouched", async () => {
    world.value.row = ended();
    world.value.openElsewhere = true;
    const { checker, directory } = rig();
    expect(await checker.release(REF, "c")).toBe("skipped_open");
    expect(directory.releases).toEqual([]);
    expect(world.value.row.releasePending).toBe(false);
    expect(world.value.calls).toContain(`lock:${ORG}:${DOMAIN}`);
  });

  test("released: the org's own row, the debt cleared, org.domain.directory_released audited", async () => {
    world.value.row = ended();
    const { checker, directory } = rig();
    expect(await checker.release(REF, "c")).toBe("released");
    expect(directory.releases).toEqual([[DOMAIN, ORG]]);
    expect(world.value.row.releasePending).toBe(false);
    expect(world.value.audits).toEqual([
      {
        action: "org.domain.directory_released",
        before: undefined,
        after: {
          status: "removed",
          domain: DOMAIN,
          reason: "removed_by_admin",
        },
      },
    ]);
  });

  test("not_held: the debt cleared, nothing audited", async () => {
    world.value.row = ended();
    const { checker, directory } = rig();
    directory.releaseAnswer = "not_held";
    expect(await checker.release(REF, "c")).toBe("not_held");
    expect(world.value.row.releasePending).toBe(false);
    expect(world.value.audits).toEqual([]);
  });
});
