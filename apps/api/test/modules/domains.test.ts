// E-mail domain claims' service (P6-06d, ADR 0086; owner rulings D2, D5,
// D7, D8, DW2, DW13, DW15), over fakes. The SQL, RLS and the guard:
// packages/db/test/migration-0016.int.test.ts; the routes end to end:
// domains.int.test.ts.
// - create: the input normalised once (invalid 422 at domain; reserved or
//   free-mail 409 email_domain.not_allowed) before any transaction; under the
//   org's lock the due pending claims expire first (audited as system,
//   each release queued); 20 verified or 5 live pending 409
//   email_domain.limit_reached; 20 claims in 24 h 429 email_domain.claim_quota with
//   Retry-After until the oldest leaves the window; the row pending with a
//   43-character base64url token, expires_at = Clock + 7 days, the first
//   check a minute later; org.domain.claimed carries the domain, never
//   the token (condition 5). Nothing reaches the directory (DW15).
// - check: open and unexpired only (409); 60 s cooldown and 30 a day
//   (429 rate_limited, Retry-After); writes domains.check {domainId,
//   createdBy}; a window that ended starts again at 1.
// - remove: pending or verified -> removed + org.domain.removed +
//   domains.release; an ended claim writes nothing; another org's 404.
// - list: the ended window is 30 days, the cap 100; get: 404.
import type { Tx } from "@bricx/db/database";
import { describe, expect, test } from "vitest";
import {
  type Identity,
  runWithRequestContext,
  setIdentity,
} from "../../src/common/db/request-context.js";
import {
  ApiError,
  ValidationError,
} from "../../src/common/errors/api-error.js";
import type { DomainClaimData } from "../../src/modules/domains/domains.dto.js";
import {
  DOMAINS_CHECK,
  DOMAINS_RELEASE,
} from "../../src/modules/domains/domains.events.js";
import type {
  ClaimCounts,
  ClaimRecord,
  DomainsRepository,
} from "../../src/modules/domains/domains.repository.js";
import {
  DomainsService,
  newToken,
} from "../../src/modules/domains/domains.service.js";
import { grantsOf } from "../support/auth.js";

const ORG = "0199e1a0-0000-7000-8000-00000000d10a";
const ADMIN = "0199e1a0-0000-7000-8000-00000000d101";
const AUTHOR = "0199e1a0-0000-7000-8000-00000000d102";
const CLAIM = "0199e1a0-0000-7000-8000-00000000d1c1";
const SESSION = "0199e1a0-0000-7000-8000-00000000d15e";
const NOW_MS = Date.UTC(2026, 10, 16, 12, 0, 0);
const NOW = new Date(NOW_MS).toISOString();
const MINUTE = 60_000;
const DAY = 86_400_000;
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

const identity: Identity = {
  orgId: ORG,
  userId: ADMIN,
  projectIds: [],
  allProjects: true,
  grants: grantsOf({ roles: ["owner"] }),
  membershipGrants: grantsOf({ roles: ["owner"] }),
  sessionId: SESSION,
  deviceId: undefined,
  acr: "mfa",
};

const signedIn = <T>(fn: () => Promise<T>) =>
  runWithRequestContext(
    { correlationId: "corr-d", ip: "127.0.0.1", deviceId: undefined },
    () => {
      setIdentity(identity);
      return fn();
    },
  );

const data = (over: Partial<DomainClaimData> = {}): DomainClaimData => ({
  id: CLAIM,
  domain: "example.com",
  status: "pending",
  endReason: null,
  recordName: "_bricx-verification.example.com",
  recordValue: `bricx-verification=${TOKEN}`,
  createdAt: NOW,
  expiresAt: new Date(NOW_MS + 7 * DAY).toISOString(),
  verifiedAt: null,
  endedAt: null,
  lastCheckedAt: null,
  nextCheckAt: new Date(NOW_MS + MINUTE).toISOString(),
  failedChecks: 0,
  ...over,
});

const record = (
  over: Partial<ClaimRecord> = {},
  claim: Partial<DomainClaimData> = {},
): ClaimRecord => ({
  data: data(claim),
  createdBy: AUTHOR,
  due: false,
  manualChecks: 0,
  manualWindowStart: null,
  lastManualAt: null,
  ...over,
});

interface World {
  counts?: Partial<ClaimCounts>;
  expired?: { id: string; domain: string; createdBy: string }[];
  found?: ClaimRecord | undefined;
  removed?: boolean;
  now?: number;
}

function harness(world: World = {}) {
  const calls: string[] = [];
  const inserted: Record<string, unknown>[] = [];
  const manual: Record<string, unknown>[] = [];
  const enqueued: { topic: string; payload: unknown }[] = [];
  const audited: { kind: string; event: Record<string, unknown> }[] = [];
  const listed: unknown[] = [];
  const tx = {} as Tx;
  const runner = {
    run: <T>(fn: (t: Tx) => Promise<T>) => {
      calls.push("tx");
      return fn(tx);
    },
  };
  const repository = {
    lockOrg: () => {
      calls.push("lock");
      return Promise.resolve();
    },
    expireDue: () => {
      calls.push("expireDue");
      return Promise.resolve(world.expired ?? []);
    },
    counts: (_tx: Tx, _org: string, since: string) => {
      calls.push(`counts:${since}`);
      return Promise.resolve({
        verified: 0,
        pending: 0,
        created: 0,
        oldestCreatedAt: null,
        ...world.counts,
      });
    },
    insert: (_tx: Tx, input: Record<string, unknown>) => {
      calls.push("insert");
      inserted.push(input);
      return Promise.resolve(
        record(
          {},
          {
            id: String(input.id),
            domain: String(input.domain),
            expiresAt: String(input.expiresAt),
            nextCheckAt: String(input.nextCheckAt),
          },
        ),
      );
    },
    list: (...args: unknown[]) => {
      listed.push(args.slice(1));
      return Promise.resolve([record()]);
    },
    find: (_tx: Tx, org: string, id: string, lock?: boolean) => {
      calls.push(`find:${String(lock ?? false)}`);
      return Promise.resolve(
        org === ORG && world.found?.data.id === id ? world.found : undefined,
      );
    },
    recordManual: (_tx: Tx, id: string, input: Record<string, unknown>) => {
      manual.push({ id, ...input });
      return Promise.resolve();
    },
    remove: () => {
      calls.push("remove");
      return Promise.resolve(world.removed ?? true);
    },
  } as unknown as DomainsRepository;
  const audit = {
    record: (_tx: Tx, event: Record<string, unknown>) => {
      audited.push({ kind: "user", event });
      return Promise.resolve({});
    },
    recordSystem: (_tx: Tx, event: Record<string, unknown>) => {
      audited.push({ kind: "system", event });
      return Promise.resolve({});
    },
  };
  const outbox = {
    enqueue: (_tx: Tx, topic: string, payload: unknown) => {
      enqueued.push({ topic, payload });
      return Promise.resolve("outbox-id");
    },
  };
  const service = new DomainsService(
    runner,
    repository,
    audit as never,
    outbox,
    { now: () => world.now ?? NOW_MS },
  );
  return { service, calls, inserted, manual, enqueued, audited, listed };
}

async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("newToken()", () => {
  test("32 random bytes, base64url, 43 characters, never repeated", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const token = newToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      seen.add(token);
    }
    expect(seen.size).toBe(200);
  });
});

describe("create (DW2, D7, D8)", () => {
  test("201 data: pending, normalised, a fresh token, 7-day expiry, first check a minute later; audited without the token", async () => {
    const h = harness();
    const claim = await signedIn(() =>
      h.service.create({ domain: "Bücher-Bau.COM." }),
    );
    expect(claim.domain).toBe("xn--bcher-bau-q9a.com");
    expect(h.calls).toEqual([
      "tx",
      "lock",
      "expireDue",
      `counts:${new Date(NOW_MS - DAY).toISOString()}`,
      "insert",
    ]);
    const input = h.inserted[0] ?? {};
    expect(input).toMatchObject({
      orgId: ORG,
      domain: "xn--bcher-bau-q9a.com",
      createdBy: ADMIN,
      now: NOW,
      expiresAt: new Date(NOW_MS + 7 * DAY).toISOString(),
      nextCheckAt: new Date(NOW_MS + MINUTE).toISOString(),
    });
    expect(String(input.token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.audited).toEqual([
      {
        kind: "user",
        event: {
          action: "org.domain.claimed",
          entityType: "org.domain",
          entityId: claim.id,
          after: {
            status: "pending",
            domain: "xn--bcher-bau-q9a.com",
            expiresAt: claim.expiresAt,
          },
        },
      },
    ]);
    expect(JSON.stringify(h.audited)).not.toContain(String(input.token));
    expect(h.enqueued).toEqual([]);
  });

  test("an invalid domain is 422 at domain; reserved or free-mail 409 email_domain.not_allowed; no transaction runs (DW8)", async () => {
    for (const domain of ["a..b", "*.x.com", "1.2.3.4", "localhost"]) {
      const h = harness();
      const error = await failure(() =>
        signedIn(() => h.service.create({ domain })),
      );
      expect(error, domain).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).envelope.issues).toEqual([
        {
          path: ["domain"],
          code: "invalid_value",
          key: "validation:invalid_value",
        },
      ]);
      expect(h.calls).toEqual([]);
    }
    for (const domain of [
      "gmail.com",
      "Outlook.com",
      "corp.internal",
      "x.test",
    ]) {
      const h = harness();
      const error = await failure(() =>
        signedIn(() => h.service.create({ domain })),
      );
      expect((error as ApiError).code, domain).toBe("email_domain.not_allowed");
      expect(h.calls).toEqual([]);
    }
  });

  test("due pending claims expire first, as system, each with its release queued", async () => {
    const h = harness({
      expired: [{ id: CLAIM, domain: "old.example.com", createdBy: AUTHOR }],
    });
    await signedIn(() => h.service.create({ domain: "example.com" }));
    expect(h.audited[0]).toEqual({
      kind: "system",
      event: {
        action: "org.domain.failed",
        entityType: "org.domain",
        entityId: CLAIM,
        before: { status: "pending", domain: "old.example.com" },
        after: {
          status: "failed",
          domain: "old.example.com",
          reason: "expired",
        },
      },
    });
    expect(h.enqueued).toEqual([
      {
        topic: DOMAINS_RELEASE,
        payload: { domainId: CLAIM, createdBy: AUTHOR },
      },
    ]);
  });

  test("count limits are 409 email_domain.limit_reached (D7)", async () => {
    for (const counts of [
      { verified: 20 },
      { pending: 5 },
      { verified: 25, pending: 9 },
    ]) {
      const h = harness({ counts });
      const error = await failure(() =>
        signedIn(() => h.service.create({ domain: "example.com" })),
      );
      expect((error as ApiError).code).toBe("email_domain.limit_reached");
      expect((error as ApiError).status).toBe(409);
      expect(h.calls).not.toContain("insert");
    }
    const h = harness({ counts: { verified: 19, pending: 4, created: 19 } });
    await signedIn(() => h.service.create({ domain: "example.com" }));
    expect(h.calls).toContain("insert");
  });

  test("the 24 h quota is 429 email_domain.claim_quota with Retry-After until the oldest leaves the window", async () => {
    const oldest = new Date(NOW_MS - DAY + 90_500).toISOString();
    const h = harness({ counts: { created: 20, oldestCreatedAt: oldest } });
    const error = (await failure(() =>
      signedIn(() => h.service.create({ domain: "example.com" })),
    )) as ApiError;
    expect(error.code).toBe("email_domain.claim_quota");
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(91);
    const none = harness({ counts: { created: 20 } });
    const fallback = (await failure(() =>
      signedIn(() => none.service.create({ domain: "example.com" })),
    )) as ApiError;
    expect(fallback.retryAfterSeconds).toBe(DAY / 1000);
  });
});

describe("check (DW13, D7)", () => {
  test("202 data: domains.check {domainId, createdBy}, the first manual check of a window", async () => {
    const h = harness({ found: record() });
    const claim = await signedIn(() => h.service.check(CLAIM));
    expect(claim.id).toBe(CLAIM);
    expect(h.calls).toEqual(["tx", "find:true"]);
    expect(h.manual).toEqual([
      { id: CLAIM, now: NOW, manualChecks: 1, windowStart: NOW },
    ]);
    expect(h.enqueued).toEqual([
      { topic: DOMAINS_CHECK, payload: { domainId: CLAIM, createdBy: AUTHOR } },
    ]);
  });

  test("an ended or expired claim is 409; another org's or an unknown one 404", async () => {
    for (const found of [
      record({}, { status: "failed", endReason: "expired" }),
      record({}, { status: "removed", endReason: "removed_by_admin" }),
      record({}, { status: "released", endReason: "org_archived" }),
      record({ due: true }),
    ]) {
      const h = harness({ found });
      const error = (await failure(() =>
        signedIn(() => h.service.check(CLAIM)),
      )) as ApiError;
      expect(error.code).toBe("request.conflict");
      expect(h.enqueued).toEqual([]);
    }
    const h = harness();
    expect(
      (
        (await failure(() =>
          signedIn(() => h.service.check(CLAIM)),
        )) as ApiError
      ).code,
    ).toBe("not_found");
  });

  test("the 60 s cooldown is 429 rate_limited with Retry-After (S12)", async () => {
    const h = harness({
      found: record({
        lastManualAt: new Date(NOW_MS - 20_000).toISOString(),
        manualChecks: 1,
        manualWindowStart: new Date(NOW_MS - 20_000).toISOString(),
      }),
    });
    const error = (await failure(() =>
      signedIn(() => h.service.check(CLAIM)),
    )) as ApiError;
    expect(error.code).toBe("rate_limited");
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(40);
    expect(h.enqueued).toEqual([]);
    const ready = harness({
      found: record({
        lastManualAt: new Date(NOW_MS - MINUTE).toISOString(),
        manualChecks: 1,
        manualWindowStart: new Date(NOW_MS - MINUTE).toISOString(),
      }),
    });
    await signedIn(() => ready.service.check(CLAIM));
    expect(ready.manual[0]).toMatchObject({
      manualChecks: 2,
      windowStart: new Date(NOW_MS - MINUTE).toISOString(),
    });
  });

  test("30 manual checks a day: the 31st is 429 until the window ends; then it starts again at 1", async () => {
    const start = new Date(NOW_MS - DAY + 3_600_000).toISOString();
    const h = harness({
      found: record({
        lastManualAt: new Date(NOW_MS - 5 * MINUTE).toISOString(),
        manualChecks: 30,
        manualWindowStart: start,
      }),
    });
    const error = (await failure(() =>
      signedIn(() => h.service.check(CLAIM)),
    )) as ApiError;
    expect(error.code).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(3_600);
    const later = harness({
      now: NOW_MS + 3_600_000,
      found: record({
        lastManualAt: new Date(NOW_MS - 5 * MINUTE).toISOString(),
        manualChecks: 30,
        manualWindowStart: start,
      }),
    });
    await signedIn(() => later.service.check(CLAIM));
    expect(later.manual[0]).toMatchObject({
      manualChecks: 1,
      windowStart: new Date(NOW_MS + 3_600_000).toISOString(),
    });
  });
});

describe("remove", () => {
  test("pending or verified: removed, audited with the domain, release queued", async () => {
    for (const status of ["pending", "verified"] as const) {
      const h = harness({ found: record({}, { status }) });
      await signedIn(() => h.service.remove(CLAIM));
      expect(h.calls).toEqual(["tx", "find:true", "remove"]);
      expect(h.audited).toEqual([
        {
          kind: "user",
          event: {
            action: "org.domain.removed",
            entityType: "org.domain",
            entityId: CLAIM,
            before: { status, domain: "example.com" },
            after: {
              status: "removed",
              domain: "example.com",
              reason: "removed_by_admin",
            },
          },
        },
      ]);
      expect(h.enqueued).toEqual([
        {
          topic: DOMAINS_RELEASE,
          payload: { domainId: CLAIM, createdBy: AUTHOR },
        },
      ]);
    }
  });

  test("an ended claim, or one that ended meanwhile, writes nothing; unknown 404", async () => {
    const ended = harness({
      found: record({}, { status: "removed", endReason: "removed_by_admin" }),
    });
    await signedIn(() => ended.service.remove(CLAIM));
    expect(ended.calls).toEqual(["tx", "find:true"]);
    const raced = harness({ found: record(), removed: false });
    await signedIn(() => raced.service.remove(CLAIM));
    expect(raced.audited).toEqual([]);
    expect(raced.enqueued).toEqual([]);
    const h = harness();
    expect(
      (
        (await failure(() =>
          signedIn(() => h.service.remove(CLAIM)),
        )) as ApiError
      ).code,
    ).toBe("not_found");
  });
});

describe("list and get", () => {
  test("list: ended in the last 30 days, at most 100; get: the claim or 404", async () => {
    const h = harness({ found: record() });
    const list = await signedIn(() => h.service.list());
    expect(list.items).toHaveLength(1);
    expect(h.listed).toEqual([
      [ORG, new Date(NOW_MS - 30 * DAY).toISOString(), 100],
    ]);
    expect((await signedIn(() => h.service.get(CLAIM))).id).toBe(CLAIM);
    const none = harness();
    expect(
      (
        (await failure(() =>
          signedIn(() => none.service.get(CLAIM)),
        )) as ApiError
      ).code,
    ).toBe("not_found");
  });
});
