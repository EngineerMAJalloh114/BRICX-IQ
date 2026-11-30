// P6-06d (ADR 0086; owner rulings D2, D5-D8, conditions 5, 7; Done-when
// DW1, DW2, DW6, DW7, DW8, DW9, DW13, DW14, DW15), against a real Postgres
// 18 with the production journal, through the real app with the
// production grants source and a Clock the tests move:
// - POST /v1/domains (org.domain.manage, an MFA administrator key):
//   201 pending, normalised (IDN to punycode, case, trailing dot), the
//   TXT name and value with a 43-character token, expiresAt = Clock + 7
//   days, nextCheckAt = Clock + 1 minute; org.domain.claimed with the
//   domain and never the token; nothing reaches the directory; replayed by
//   its Idempotency-Key; 422 at domain for a malformed one, 409
//   email_domain.not_allowed for free-mail or reserved, 409 email_domain.duplicate,
//   409 email_domain.limit_reached at 5 pending, 429 email_domain.claim_quota with
//   Retry-After at 20 created in 24 h.
// - Who: a member without the key 403; at acr pwd 401
//   permission.step_up_required (reads stay 200); the auditor reads but
//   never writes; another org's claim is 404 and never listed.
// - GET list (newest first; ended claims for 30 days) and one claim:
//   lastCheckedAt, nextCheckAt, failedChecks exposed (D4).
// - POST /:id/check: 202 and domains.check {domainId, createdBy}; 60 s
//   cooldown and 30 a day as 429 rate_limited with Retry-After; an ended
//   claim 409.
// - DELETE /:id: 204, removed, org.domain.removed, domains.release; again
//   204 with nothing written.
// - Expiry (DW7): a claim past expires_at by the DATABASE clock is ended
//   lazily (failed/expired as system, release queued) by the next claim.
// - Archive (DW14): every open claim ends with the org (org_archived),
//   each audited with its release queued, in the archive's transaction.
// - DW15: two orgs may both hold the same domain pending.
// - DW9: no token in an audit row, an outbox payload or a log line.
import { Writable } from "node:stream";
import { loadApiConfig } from "@bricx/config/api";
import {
  type BootstrappedPostgres,
  type StartedValkey,
  appDatabase,
  exampleValue,
  startPostgres,
  startValkey,
} from "@bricx/db-bootstrap/stack";
import { migrate } from "@bricx/db/migrate";
import { ErrorEnvelopeSchema } from "@bricx/validation/error-envelope";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../../src/app.js";
import { IDEMPOTENCY_KEY_HEADER } from "../../src/common/idempotency/decorator.js";
import {
  DomainClaim,
  DomainList,
} from "../../src/modules/domains/domains.dto.js";
import { apiEnv } from "../env.js";
import { fakeProbes } from "../probes.js";
import {
  TestIssuer,
  applyAccess,
  bearer,
  fixedRevocations,
  seedId,
  seedUsers,
} from "../support/auth.js";
import { memoryRateLimits } from "../support/rate-limit.js";

const HOOK_MS = 300_000;
const DOMAINS = "/v1/domains";
const MINUTE = 60_000;
const DAY = 86_400_000;

let pg18: BootstrappedPostgres;
let valkey: StartedValkey;
let issuer: TestIssuer;
let app: NestFastifyApplication;
const lines: string[] = [];
let at = 0;
const nowS = () => Math.floor(at / 1000);
const catchUp = () => {
  at = Math.max(at, Math.floor(Date.now() / 1000) * 1000);
};

const urlFor = (role: string, key: string) =>
  `postgres://${role}:${exampleValue(key)}@${pg18.container.getHost()}:${String(pg18.container.getMappedPort(5432))}/${appDatabase}`;

async function asAdmin<R extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<R[]> {
  const admin = await pg18.admin();
  try {
    return (await admin.query<R>(text, params)).rows;
  } finally {
    await admin.end();
  }
}

const subOf = (user: string) => `domains-${user}`;
let keyCounter = 0;
const newKey = () => {
  keyCounter += 1;
  return `domains-key-${String(keyCounter)}`;
};

interface Org {
  id: string;
  owner: string;
  member: string;
  auditor: string;
}

async function newOrg(): Promise<Org> {
  catchUp();
  const org = {
    id: seedId(),
    owner: seedId(),
    member: seedId(),
    auditor: seedId(),
  };
  await seedUsers(
    asAdmin,
    [org.owner, org.member, org.auditor].map((u) => ({ id: u, sub: subOf(u) })),
  );
  await applyAccess(asAdmin, {
    orgId: org.id,
    userId: org.owner,
    role: "owner",
  });
  await applyAccess(asAdmin, {
    orgId: org.id,
    userId: org.member,
    role: "member",
  });
  await applyAccess(asAdmin, {
    orgId: org.id,
    userId: org.auditor,
    role: "auditor",
  });
  return org;
}

interface CallOptions {
  acr?: "mfa" | "pwd";
  key?: string;
}

type Res = Awaited<ReturnType<NestFastifyApplication["inject"]>>;
async function call(
  org: Org,
  user: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Res> {
  const token = await issuer.token({
    sub: subOf(user),
    org_id: org.id,
    acr: options.acr ?? "mfa",
    auth_time: nowS(),
    // A sign-in of its own per call: the Clock jumps days back and forth
    // here, past the session idle limit.
    sid: `domains-sid-${seedId()}`,
  });
  const headers: Record<string, string> = bearer(token);
  if (method === "POST" && url === DOMAINS) {
    headers[IDEMPOTENCY_KEY_HEADER] = options.key ?? newKey();
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.inject({
    method,
    url,
    headers,
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

function expectProblem(res: Res, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const parsed = ErrorEnvelopeSchema.safeParse(JSON.parse(res.body));
  expect(parsed.success).toBe(true);
  expect(parsed.data).toMatchObject({ status, code, key: `errors:${code}` });
}

const claimOf = (res: Res, status = 200) => {
  expect(res.statusCode, res.body).toBe(status);
  return DomainClaim.schema.parse(JSON.parse(res.body));
};

const create = (org: Org, domain: string, options: CallOptions = {}) =>
  call(org, org.owner, "POST", DOMAINS, { domain }, options);

const row = async (id: string) =>
  (
    await asAdmin<{
      status: string;
      end_reason: string | null;
      release_pending: boolean;
      token: string;
      manual_checks: number;
    }>(
      "SELECT status, end_reason, release_pending, token, manual_checks FROM bricx.org_domains WHERE id = $1",
      [id],
    )
  )[0];
const auditOf = (entityId: string) =>
  asAdmin<{
    action: string;
    actor_id: string | null;
    before: unknown;
    after: unknown;
  }>(
    "SELECT action, actor_id::text, before, after FROM bricx.audit_events WHERE entity_id = $1 ORDER BY seq",
    [entityId],
  );
const outboxOf = (domainId: string) =>
  asAdmin<{ topic: string; payload: Record<string, unknown> }>(
    "SELECT topic, payload FROM bricx.outbox WHERE payload->>'domainId' = $1 ORDER BY id",
    [domainId],
  );

beforeAll(async () => {
  [pg18, valkey, issuer] = await Promise.all([
    startPostgres(),
    startValkey(),
    TestIssuer.start(),
  ]);
  await migrate({
    reveal: () => urlFor("bricx_owner", "BRICX_OWNER_PASSWORD"),
  });
  at = Math.floor(Date.now() / 1000) * 1000;
  issuer.nowSeconds = nowS;
  app = await createApp(
    loadApiConfig(
      apiEnv({
        ...issuer.env(),
        DATABASE_URL: urlFor("bricx_app", "BRICX_APP_PASSWORD"),
        VALKEY_URL: valkey.url(),
        RATE_LIMIT_AUTH_ADJACENT: "ip=100000,user=100000,org=100000,window=600",
      }),
    ),
    {
      probes: fakeProbes(),
      revocationStore: fixedRevocations(),
      rateLimitStore: memoryRateLimits(),
      clock: { now: () => at },
      logStream: new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(...chunk.toString("utf8").split("\n").filter(Boolean));
          done();
        },
      }),
    },
  );
  await app.init();
}, HOOK_MS);
afterAll(async () => {
  await app.close().catch(() => undefined);
  await issuer.close();
  await valkey.stop();
  await pg18.container.stop();
}, HOOK_MS);

describe("POST /v1/domains (DW1, DW2)", () => {
  test("201: pending, normalised, the TXT record, 7-day expiry, first check in a minute; audited without the token; nothing for the directory", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "Bücher-Bau.EXAMPLE.org."), 201);
    expect(claim).toMatchObject({
      domain: "xn--bcher-bau-q9a.example.org",
      status: "pending",
      endReason: null,
      recordName: "_bricx-verification.xn--bcher-bau-q9a.example.org",
      verifiedAt: null,
      endedAt: null,
      lastCheckedAt: null,
      failedChecks: 0,
    });
    expect(claim.recordValue).toMatch(/^bricx-verification=[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(claim.expiresAt) - at).toBe(7 * DAY);
    expect(Date.parse(claim.nextCheckAt ?? "") - at).toBe(MINUTE);
    const stored = await row(claim.id);
    expect(`bricx-verification=${stored?.token ?? ""}`).toBe(claim.recordValue);
    expect(await auditOf(claim.id)).toEqual([
      {
        action: "org.domain.claimed",
        actor_id: org.owner,
        before: null,
        after: {
          status: "pending",
          domain: "xn--bcher-bau-q9a.example.org",
          expiresAt: claim.expiresAt,
        },
      },
    ]);
    expect(await outboxOf(claim.id)).toEqual([]);
  });

  test("replayed by its Idempotency-Key: the same answer, one row", async () => {
    const org = await newOrg();
    const key = newKey();
    const first = claimOf(
      await create(org, "replay.example.com", { key }),
      201,
    );
    const again = claimOf(
      await create(org, "replay.example.com", { key }),
      201,
    );
    expect(again).toEqual(first);
    const [count] = await asAdmin<{ n: number }>(
      "SELECT count(*)::int AS n FROM bricx.org_domains WHERE org_id = $1",
      [org.id],
    );
    expect(count?.n).toBe(1);
  });

  test("422 at domain for a malformed one; 409 email_domain.not_allowed for free-mail or reserved; nothing written (DW8)", async () => {
    const org = await newOrg();
    for (const domain of [
      "a..b",
      "*.x.com",
      "1.2.3.4",
      "a_b.example.com",
      "x".repeat(254),
    ]) {
      const res = await create(org, domain);
      expect(res.statusCode, domain).toBe(422);
    }
    expect((await create(org, "nodot")).statusCode).toBe(422);
    for (const domain of [
      "gmail.com",
      "Yahoo.com.",
      "corp.local",
      "x.internal",
    ]) {
      expectProblem(await create(org, domain), 409, "email_domain.not_allowed");
    }
    const res = await call(org, org.owner, "POST", DOMAINS, {
      domain: "a.example.com",
      extra: 1,
    });
    expect(res.statusCode).toBe(422);
    const [count] = await asAdmin<{ n: number }>(
      "SELECT count(*)::int AS n FROM bricx.org_domains WHERE org_id = $1",
      [org.id],
    );
    expect(count?.n).toBe(0);
  });

  test("409 email_domain.duplicate for an open claim of the org; another org may claim it pending too (DW15)", async () => {
    const a = await newOrg();
    const b = await newOrg();
    claimOf(await create(a, "shared.example.com"), 201);
    expectProblem(
      await create(a, "SHARED.example.com."),
      409,
      "email_domain.duplicate",
    );
    claimOf(await create(b, "shared.example.com"), 201);
  });

  test("409 email_domain.limit_reached at 5 pending; 429 email_domain.claim_quota with Retry-After at 20 created in 24 h (D7)", async () => {
    const org = await newOrg();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(claimOf(await create(org, `p${String(i)}.example.com`), 201).id);
    }
    expectProblem(
      await create(org, "p5.example.com"),
      409,
      "email_domain.limit_reached",
    );
    // Removed claims still count toward the 24 h quota.
    for (let i = 5; i < 20; i += 1) {
      const id = ids.shift();
      if (id === undefined) throw new Error("no claim");
      expect(
        (await call(org, org.owner, "DELETE", `${DOMAINS}/${id}`)).statusCode,
      ).toBe(204);
      ids.push(claimOf(await create(org, `p${String(i)}.example.com`), 201).id);
    }
    const id = ids.shift() ?? "";
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${id}`)).statusCode,
    ).toBe(204);
    const refused = await create(org, "p20.example.com");
    expectProblem(refused, 429, "email_domain.claim_quota");
    const retry = Number(refused.headers["retry-after"]);
    expect(retry).toBeGreaterThan(DAY / 1000 - 600);
    expect(retry).toBeLessThanOrEqual(DAY / 1000);
    at += DAY;
    claimOf(await create(org, "p20.example.com"), 201);
  });
});

describe("who may (D6, DW2)", () => {
  test("a member without the key is 403; the auditor reads but never writes", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "who.example.com"), 201);
    expect(
      (
        await call(org, org.member, "POST", DOMAINS, {
          domain: "m.example.com",
        })
      ).statusCode,
    ).toBe(403);
    expect((await call(org, org.member, "GET", DOMAINS)).statusCode).toBe(403);
    expect(
      (await call(org, org.member, "GET", `${DOMAINS}/${claim.id}`)).statusCode,
    ).toBe(403);
    expect((await call(org, org.auditor, "GET", DOMAINS)).statusCode).toBe(200);
    expect(
      (await call(org, org.auditor, "GET", `${DOMAINS}/${claim.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await call(org, org.auditor, "POST", DOMAINS, {
          domain: "a.example.com",
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await call(org, org.auditor, "POST", `${DOMAINS}/${claim.id}/check`))
        .statusCode,
    ).toBe(403);
    expect(
      (await call(org, org.auditor, "DELETE", `${DOMAINS}/${claim.id}`))
        .statusCode,
    ).toBe(403);
    expect((await row(claim.id))?.status).toBe("pending");
  });

  test("an administrator write at acr pwd is 401 permission.step_up_required; reads stay 200", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "mfa.example.com"), 201);
    expectProblem(
      await create(org, "pwd.example.com", { acr: "pwd" }),
      401,
      "permission.step_up_required",
    );
    expectProblem(
      await call(
        org,
        org.owner,
        "DELETE",
        `${DOMAINS}/${claim.id}`,
        undefined,
        { acr: "pwd" },
      ),
      401,
      "permission.step_up_required",
    );
    expect(
      (await call(org, org.owner, "GET", DOMAINS, undefined, { acr: "pwd" }))
        .statusCode,
    ).toBe(200);
  });

  test("another org's claim is 404 everywhere and never listed", async () => {
    const a = await newOrg();
    const b = await newOrg();
    const claim = claimOf(await create(a, "mine.example.com"), 201);
    for (const [method, url] of [
      ["GET", `${DOMAINS}/${claim.id}`],
      ["POST", `${DOMAINS}/${claim.id}/check`],
      ["DELETE", `${DOMAINS}/${claim.id}`],
    ] as const) {
      expectProblem(await call(b, b.owner, method, url), 404, "not_found");
    }
    const list = DomainList.schema.parse(
      JSON.parse((await call(b, b.owner, "GET", DOMAINS)).body),
    );
    expect(list.items.map((i) => i.id)).not.toContain(claim.id);
    expect((await row(claim.id))?.status).toBe("pending");
  });
});

describe("GET (D4)", () => {
  test("newest first, open and recently ended claims, with the check bookkeeping", async () => {
    const org = await newOrg();
    const first = claimOf(await create(org, "one.example.com"), 201);
    at += 1000;
    const second = claimOf(await create(org, "two.example.com"), 201);
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${first.id}`))
        .statusCode,
    ).toBe(204);
    const list = DomainList.schema.parse(
      JSON.parse((await call(org, org.owner, "GET", DOMAINS)).body),
    );
    expect(list.items.map((i) => [i.id, i.status])).toEqual([
      [second.id, "pending"],
      [first.id, "removed"],
    ]);
    const ended = list.items[1];
    expect(ended).toMatchObject({
      endReason: "removed_by_admin",
      recordValue: null,
      nextCheckAt: null,
    });
    const one = claimOf(
      await call(org, org.owner, "GET", `${DOMAINS}/${second.id}`),
    );
    expect(one).toEqual(list.items[0]);
    expect(Object.keys(one)).toEqual(
      expect.arrayContaining(["lastCheckedAt", "nextCheckAt", "failedChecks"]),
    );
    expectProblem(
      await call(org, org.owner, "GET", `${DOMAINS}/${seedId()}`),
      404,
      "not_found",
    );
    expect(
      (await call(org, org.owner, "GET", `${DOMAINS}/not-an-id`)).statusCode,
    ).toBe(422);
  });
});

describe("POST /v1/domains/:id/check (DW13, D7)", () => {
  test("202 and domains.check {domainId, createdBy}; a second within 60 s is 429 with Retry-After; then 202 again", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "check.example.com"), 201);
    const res = await call(
      org,
      org.owner,
      "POST",
      `${DOMAINS}/${claim.id}/check`,
    );
    expect(claimOf(res, 202).id).toBe(claim.id);
    expect(await outboxOf(claim.id)).toEqual([
      {
        topic: "domains.check",
        payload: { domainId: claim.id, createdBy: org.owner },
      },
    ]);
    at += 20_000;
    const refused = await call(
      org,
      org.owner,
      "POST",
      `${DOMAINS}/${claim.id}/check`,
    );
    expectProblem(refused, 429, "rate_limited");
    expect(refused.headers["retry-after"]).toBe("40");
    at += 40_000;
    claimOf(
      await call(org, org.owner, "POST", `${DOMAINS}/${claim.id}/check`),
      202,
    );
    expect((await row(claim.id))?.manual_checks).toBe(2);
    // Manual checks are not audited and never touch the schedule.
    expect((await auditOf(claim.id)).map((a) => a.action)).toEqual([
      "org.domain.claimed",
    ]);
  });

  test("30 manual checks a day; the 31st is 429 until the window ends", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "daily.example.com"), 201);
    for (let i = 0; i < 30; i += 1) {
      claimOf(
        await call(org, org.owner, "POST", `${DOMAINS}/${claim.id}/check`),
        202,
      );
      at += MINUTE;
    }
    const refused = await call(
      org,
      org.owner,
      "POST",
      `${DOMAINS}/${claim.id}/check`,
    );
    expectProblem(refused, 429, "rate_limited");
    expect(Number(refused.headers["retry-after"])).toBe(DAY / 1000 - 30 * 60);
    at += DAY;
    claimOf(
      await call(org, org.owner, "POST", `${DOMAINS}/${claim.id}/check`),
      202,
    );
  });

  test("an ended claim is 409 request.conflict", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "ended.example.com"), 201);
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${claim.id}`))
        .statusCode,
    ).toBe(204);
    expectProblem(
      await call(org, org.owner, "POST", `${DOMAINS}/${claim.id}/check`),
      409,
      "request.conflict",
    );
  });
});

describe("DELETE /v1/domains/:id (DW6)", () => {
  test("204: removed, audited with the domain, release queued; again 204 with nothing written", async () => {
    const org = await newOrg();
    const claim = claimOf(await create(org, "gone.example.com"), 201);
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${claim.id}`))
        .statusCode,
    ).toBe(204);
    expect(await row(claim.id)).toMatchObject({
      status: "removed",
      end_reason: "removed_by_admin",
      release_pending: true,
    });
    expect((await auditOf(claim.id)).map((a) => [a.action, a.after])).toEqual([
      ["org.domain.claimed", expect.anything()],
      [
        "org.domain.removed",
        {
          status: "removed",
          domain: "gone.example.com",
          reason: "removed_by_admin",
        },
      ],
    ]);
    expect(await outboxOf(claim.id)).toEqual([
      {
        topic: "domains.release",
        payload: { domainId: claim.id, createdBy: org.owner },
      },
    ]);
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${claim.id}`))
        .statusCode,
    ).toBe(204);
    expect(await auditOf(claim.id)).toHaveLength(2);
    expect(await outboxOf(claim.id)).toHaveLength(1);
    // The domain is free for the org again.
    claimOf(await create(org, "gone.example.com"), 201);
  });
});

describe("expiry at the database clock (DW7)", () => {
  test("a claim past expires_at is ended by the next claim: failed/expired as system, release queued; check is 409", async () => {
    const org = await newOrg();
    // Created 8 days before the database clock: expires_at is a day past.
    const saved = at;
    at = Math.floor(Date.now() / 1000) * 1000 - 8 * DAY;
    const old = claimOf(await create(org, "old.example.com"), 201);
    at = saved;
    expectProblem(
      await call(org, org.owner, "POST", `${DOMAINS}/${old.id}/check`),
      409,
      "request.conflict",
    );
    expect((await row(old.id))?.status).toBe("pending");
    claimOf(await create(org, "new.example.com"), 201);
    expect(await row(old.id)).toMatchObject({
      status: "failed",
      end_reason: "expired",
      release_pending: true,
    });
    const audit = await auditOf(old.id);
    expect(audit.map((a) => [a.action, a.actor_id])).toEqual([
      ["org.domain.claimed", org.owner],
      ["org.domain.failed", null],
    ]);
    expect(await outboxOf(old.id)).toEqual([
      {
        topic: "domains.release",
        payload: { domainId: old.id, createdBy: org.owner },
      },
    ]);
  });
});

describe("organisation archive (DW14)", () => {
  test("every open claim ends with the org, audited, each release queued", async () => {
    const org = await newOrg();
    const pending = claimOf(await create(org, "arch-p.example.com"), 201);
    const verified = claimOf(await create(org, "arch-v.example.com"), 201);
    await asAdmin(
      "UPDATE bricx.org_domains SET status = 'verified', verified_at = now() WHERE id = $1",
      [verified.id],
    );
    const removed = claimOf(await create(org, "arch-r.example.com"), 201);
    expect(
      (await call(org, org.owner, "DELETE", `${DOMAINS}/${removed.id}`))
        .statusCode,
    ).toBe(204);
    const res = await call(
      org,
      org.owner,
      "POST",
      "/v1/organizations/current/archive",
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(await row(pending.id)).toMatchObject({
      status: "failed",
      end_reason: "org_archived",
      release_pending: true,
    });
    expect(await row(verified.id)).toMatchObject({
      status: "released",
      end_reason: "org_archived",
      release_pending: true,
    });
    expect((await row(removed.id))?.status).toBe("removed");
    expect((await auditOf(pending.id)).at(-1)).toMatchObject({
      action: "org.domain.failed",
      after: {
        status: "failed",
        domain: "arch-p.example.com",
        reason: "org_archived",
      },
    });
    expect((await auditOf(verified.id)).at(-1)).toMatchObject({
      action: "org.domain.released",
      after: {
        status: "released",
        domain: "arch-v.example.com",
        reason: "org_archived",
      },
    });
    for (const claim of [pending, verified]) {
      expect(await outboxOf(claim.id)).toEqual([
        {
          topic: "domains.release",
          payload: { domainId: claim.id, createdBy: org.owner },
        },
      ]);
    }
  });
});

describe("no token anywhere but the answer and the row (DW9, condition 5)", () => {
  test("audit rows, outbox payloads and log lines never carry a token", async () => {
    const tokens = await asAdmin<{ token: string }>(
      "SELECT token FROM bricx.org_domains",
    );
    expect(tokens.length).toBeGreaterThan(10);
    const audit = JSON.stringify(
      await asAdmin(
        "SELECT before, after FROM bricx.audit_events WHERE entity_type = 'org.domain'",
      ),
    );
    const outbox = JSON.stringify(
      await asAdmin(
        "SELECT payload FROM bricx.outbox WHERE topic LIKE 'domains.%'",
      ),
    );
    const logs = lines.join("\n");
    expect(lines.length).toBeGreaterThan(10);
    for (const { token } of tokens) {
      expect(audit).not.toContain(token);
      expect(outbox).not.toContain(token);
      expect(logs).not.toContain(token);
    }
    expect(outbox).not.toContain("example.com");
  });
});
