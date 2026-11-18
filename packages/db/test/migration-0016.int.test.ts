// P6-06d migration 0016 (ADR 0086; owner conditions 1-3; Done-when DW7,
// DW10, DW12, DW13, DW15), against a real Postgres 18 with the production
// journal:
// - it applies forward-only on a database already at 0015 that holds
//   data, and again on an empty one (the full journal);
// - bricx.org_domains: FORCE RLS on org.domain (another org's rows are
//   invisible and refused, 42501), bricx_app UPDATE on the bookkeeping
//   columns only (never org, domain, token, author or times; no DELETE);
//   the CHECKs (token, domain shape, status and end-reason pairs, open
//   times, failures);
// - the guard (P606E, every role, condition 1): a claim starts pending
//   with clean bookkeeping; its identity never changes; it moves forward
//   only (pending -> verified | failed | removed; verified -> removed |
//   released; never back, S10); failed/expired only once the DATABASE
//   clock reaches expires_at, and a pending claim at its expires_at can
//   no longer be verified (DW7, S13: the boundary instant itself); an
//   ended claim changes only release_pending;
// - one open claim per org and domain (23505); the same domain open in
//   another org is allowed (DW15); a removed claim frees it;
// - the statements the worker and the API share (@bricx/db/domains):
//   readClaim, verifyClaim, recordCheck, endClaim, setReleasePending,
//   openClaimExists, lockClaimKey, endOrgDomains;
// - app.domains_due(limit) (bricx_relay only): due checks, due re-checks
//   and owed releases of every org, ids and kind only, capped at 100;
// - app.mfa_admin_keys() holds org.domain.manage.org;
// - the auditor backfill (architect condition 3, ruling 4d): every open
//   auditor role of an existing organisation gains org.domain.read.org
//   once; no other role, no archived role and no auditor already holding
//   it changes; the temporary policy is gone; a rerun adds nothing.
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type BootstrappedPostgres,
  type Role,
  appDatabase,
  exampleValue,
  rolePasswordKeys,
  startPostgres,
} from "@bricx/db-bootstrap/stack";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type Database,
  type RelayDatabase,
  openDatabase,
  openRelayDatabase,
} from "../src/database.js";
import {
  domainsDue,
  endClaim,
  endOrgDomains,
  lockClaimKey,
  openClaimExists,
  readClaim,
  recordCheck,
  setReleasePending,
  verifyClaim,
} from "../src/domains.js";
import { MIGRATIONS_DIR, migrate } from "../src/migrate.js";
import { DOMAIN_APP_COLUMNS } from "../src/rls.js";

const CHECK = "23514";
const UNIQUE = "23505";
const DENIED = "42501";
const GUARD = "P606E";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let pg18: BootstrappedPostgres;
let app: Database;
let relay: RelayDatabase;
let n = 0;
const nextId = (): string => {
  n += 1;
  return `0199e1da-${n.toString(16).padStart(4, "0")}-7000-8000-${randomUUID().slice(-12)}`;
};

const urlFor = (role: Role) => ({
  reveal: () =>
    `postgres://${role}:${exampleValue(rolePasswordKeys[role])}@${pg18.container.getHost()}:${String(pg18.container.getMappedPort(5432))}/${appDatabase}`,
});

async function asAdmin<R extends pg.QueryResultRow>(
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

/** The SQLSTATE a statement fails with ("none" when it succeeds). */
async function sqlStateOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    let at: unknown = error;
    for (let depth = 0; depth < 5 && at !== undefined; depth += 1) {
      const code = (at as { code?: unknown }).code;
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
      at = (at as { cause?: unknown }).cause;
    }
    return "unknown";
  }
  return "none";
}
const adminState = (text: string, params: unknown[] = []) =>
  sqlStateOf(() => asAdmin(text, params));

/** Statements as bricx_app in `orgId`'s context, one transaction. */
async function asApp(
  orgId: string,
  userId: string,
  text: string,
  params: unknown[] = [],
): Promise<pg.QueryResultRow[]> {
  const client = new pg.Client({
    connectionString: urlFor("bricx_app").reveal(),
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.project_ids', '', true)",
      [orgId, userId],
    );
    const result = await client.query<pg.QueryResultRow>(text, params);
    await client.query("COMMIT");
    return result.rows;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
const appState = (
  orgId: string,
  userId: string,
  text: string,
  params: unknown[] = [],
) => sqlStateOf(() => asApp(orgId, userId, text, params));

/**
 * The production migrations up to and including `last`, in a temp
 * folder, so a later migration (or a module pnpm new-module scaffolds)
 * never changes what this file applies.
 */
async function migrationsThrough(last: number): Promise<string> {
  const journal = JSON.parse(
    await readFile(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"),
  ) as { entries: { idx: number; tag: string }[] };
  const entries = journal.entries.filter((e) => e.idx <= last);
  expect(entries.at(-1)?.idx).toBe(last);
  const dir = await mkdtemp(path.join(os.tmpdir(), `bricx-${String(last)}-`));
  await mkdir(path.join(dir, "meta"));
  await writeFile(
    path.join(dir, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries }, null, 2),
  );
  for (const e of entries) {
    await copyFile(
      path.join(MIGRATIONS_DIR, `${e.tag}.sql`),
      path.join(dir, `${e.tag}.sql`),
    );
  }
  return dir;
}

const org = { a: "", b: "" };
const user = { a: "", b: "" };

/** Roles seeded at 0015 for the auditor backfill (condition 3). */
const seeded = {
  auditorA: "",
  viewerA: "",
  customA: "",
  auditorArchivedB: "",
  auditorHoldingC: "",
  orgC: "",
};
let before: { id: string; role_id: string; permission: string }[] = [];

async function seedRole(
  orgId: string,
  key: string,
  system: string | null,
  permissions: string[],
  archived = false,
): Promise<string> {
  const id = nextId();
  await asAdmin(
    `INSERT INTO bricx.roles (id, org_id, key, name, system_key, created_at, updated_at, archived_at)
     VALUES ($1, $2, $3, $3, $4, now() - interval '30 days', now() - interval '30 days',
             CASE WHEN $5 THEN now() - interval '1 day' END)`,
    [id, orgId, key, system, archived],
  );
  for (const permission of permissions) {
    await asAdmin(
      `INSERT INTO bricx.role_permissions (id, org_id, role_id, permission, granted_at)
       VALUES ($1, $2, $3, $4, now() - interval '30 days')`,
      [nextId(), orgId, id, permission],
    );
  }
  return id;
}

const AUDITOR_KEY = "org.domain.read.org";

/** 0016's backfill statements, between its backfill markers. */
async function backfillStatements(): Promise<string[]> {
  const text = await readFile(
    path.join(MIGRATIONS_DIR, "0016_domain_verification.sql"),
    "utf8",
  );
  const statements = text.split("--> statement-breakpoint");
  const start = statements.findIndex((x) => x.includes("-- backfill:begin"));
  const end = statements.findIndex((x) => x.includes("-- backfill:end"));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return statements.slice(start, end + 1);
}

async function seedOrg(id: string, slug: string): Promise<void> {
  await asAdmin(
    `INSERT INTO bricx.organizations
       (id, slug, legal_name, country, default_currency, default_language,
        timezone, units, data_region, created_at, updated_at)
     VALUES ($1, $2, $2, 'SL', 'SLE', 'en', 'Africa/Freetown', 'metric',
        'af-south-1', now() - interval '30 days', now() - interval '30 days')`,
    [id, slug],
  );
}

async function seedUser(label: string): Promise<string> {
  const id = nextId();
  await asAdmin(
    `INSERT INTO bricx.users (id, keycloak_sub, created_at, last_seen_at)
     VALUES ($1, $2, now() - interval '30 days', now() - interval '30 days')`,
    [id, `m16-${label}-${id.slice(-6)}`],
  );
  return id;
}

interface ClaimOptions {
  domain?: string;
  /** Offsets from the database clock, in ms. */
  createdMs?: number;
  expiresMs?: number;
  nextMs?: number;
}

/** A pending claim as the superuser; times relative to the database clock. */
async function claim(
  orgId: string,
  by: string,
  o: ClaimOptions = {},
): Promise<string> {
  const id = nextId();
  await asAdmin(
    `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by,
       created_at, updated_at, expires_at, next_check_at)
     VALUES ($1, $2, $3, $4, $5,
       now() + make_interval(secs => $6::double precision / 1000),
       now() + make_interval(secs => $6::double precision / 1000),
       now() + make_interval(secs => $7::double precision / 1000),
       now() + make_interval(secs => $8::double precision / 1000))`,
    [
      id,
      orgId,
      o.domain ?? `d${id.slice(-8)}.example.com`,
      TOKEN,
      by,
      o.createdMs ?? -HOUR,
      o.expiresMs ?? 6 * DAY,
      o.nextMs ?? -1000,
    ],
  );
  return id;
}

const statusOf = async (id: string) =>
  (
    await asAdmin<{
      status: string;
      end_reason: string | null;
      release_pending: boolean;
    }>(
      "SELECT status, end_reason, release_pending FROM bricx.org_domains WHERE id = $1",
      [id],
    )
  )[0];

const ctx = (orgId: string, userId: string) => ({
  orgId,
  userId,
  projectIds: [],
});

beforeAll(async () => {
  pg18 = await startPostgres();
  // Forward-only on a database that already holds data at 0015 (DW12).
  await migrate(urlFor("bricx_owner"), await migrationsThrough(15));
  org.a = nextId();
  org.b = nextId();
  await seedOrg(org.a, "m16-a");
  await seedOrg(org.b, "m16-b");
  user.a = await seedUser("a");
  user.b = await seedUser("b");
  // Condition 3: roles as an existing organisation holds them at 0015.
  seeded.orgC = nextId();
  await seedOrg(seeded.orgC, "m16-c");
  seeded.auditorA = await seedRole(org.a, "auditor", "auditor", [
    "org.audit.read.org",
  ]);
  seeded.viewerA = await seedRole(org.a, "viewer", "viewer", [
    "org.member.read.org",
  ]);
  seeded.customA = await seedRole(org.a, "reviewer", null, [
    "org.audit.read.org",
  ]);
  seeded.auditorArchivedB = await seedRole(
    org.b,
    "auditor",
    "auditor",
    ["org.audit.read.org"],
    true,
  );
  seeded.auditorHoldingC = await seedRole(seeded.orgC, "auditor", "auditor", [
    "org.audit.read.org",
    AUDITOR_KEY,
  ]);
  before = await asAdmin(
    "SELECT id::text AS id, role_id::text AS role_id, permission FROM bricx.role_permissions ORDER BY id",
  );
  const applied = await migrate(
    urlFor("bricx_owner"),
    await migrationsThrough(16),
  );
  expect(applied.applied).toEqual(["0016_domain_verification"]);
  app = openDatabase(urlFor("bricx_app"));
  relay = openRelayDatabase(urlFor("bricx_relay"));
}, 300_000);
afterAll(async () => {
  await app.close();
  await relay.close();
  await pg18.container.stop();
});

describe("migration 0016 on a database at 0015 with data (DW12)", () => {
  test("the table: FORCE RLS, owned by bricx_owner, UPDATE only on the bookkeeping columns", async () => {
    const [table] = await asAdmin<{
      rls: boolean;
      force: boolean;
      owner: string;
    }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force,
              pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE oid = 'bricx.org_domains'::regclass`,
    );
    expect(table).toEqual({ rls: true, force: true, owner: "bricx_owner" });
    const grants = await asAdmin<{ p: string }>(
      `SELECT privilege_type AS p FROM information_schema.role_table_grants
       WHERE table_schema = 'bricx' AND table_name = 'org_domains' AND grantee = 'bricx_app'
       ORDER BY 1`,
    );
    // DELETE is the schema default; with no DELETE policy under FORCE RLS
    // it matches no row (the ADR 0054 pattern; proven below).
    expect(grants.map((g) => g.p)).toEqual(["DELETE", "INSERT", "SELECT"]);
    const columns = await asAdmin<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.column_privileges
       WHERE table_schema = 'bricx' AND table_name = 'org_domains'
         AND grantee = 'bricx_app' AND privilege_type = 'UPDATE'
       ORDER BY 1`,
    );
    expect(columns.map((c) => c.c)).toEqual([...DOMAIN_APP_COLUMNS].sort());
    for (const forbidden of [
      "org_id",
      "domain",
      "token",
      "created_by",
      "created_at",
      "expires_at",
      "id",
    ]) {
      expect(DOMAIN_APP_COLUMNS).not.toContain(forbidden);
    }
  });
});

describe("RLS and grants (DW10)", () => {
  test("another org's claim is invisible and cannot be written into another org", async () => {
    const id = await claim(org.a, user.a);
    expect(
      await asApp(
        org.a,
        user.a,
        "SELECT id FROM bricx.org_domains WHERE id = $1",
        [id],
      ),
    ).toHaveLength(1);
    expect(
      await asApp(
        org.b,
        user.b,
        "SELECT id FROM bricx.org_domains WHERE id = $1",
        [id],
      ),
    ).toHaveLength(0);
    expect(
      await asApp(
        org.b,
        user.b,
        "UPDATE bricx.org_domains SET failed_checks = failed_checks WHERE id = $1 RETURNING id",
        [id],
      ),
    ).toHaveLength(0);
    expect(
      await appState(
        org.b,
        user.b,
        `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by, created_at, updated_at, expires_at, next_check_at)
         VALUES ($1, $2, 'x.example.com', $3, $4, now(), now(), now() + interval '1 day', now())`,
        [nextId(), org.a, TOKEN, user.b],
      ),
    ).toBe(DENIED);
  });

  test("bricx_app cannot change identity columns or delete (42501)", async () => {
    const id = await claim(org.a, user.a);
    for (const statement of [
      "UPDATE bricx.org_domains SET domain = 'other.example.com' WHERE id = $1",
      "UPDATE bricx.org_domains SET token = token WHERE id = $1",
      "UPDATE bricx.org_domains SET org_id = org_id WHERE id = $1",
      "UPDATE bricx.org_domains SET expires_at = expires_at WHERE id = $1",
      "UPDATE bricx.org_domains SET created_by = created_by WHERE id = $1",
    ]) {
      expect([
        statement,
        await appState(org.a, user.a, statement, [id]),
      ]).toEqual([statement, DENIED]);
    }
  });

  test("a DELETE as bricx_app matches no row (no DELETE policy)", async () => {
    const id = await claim(org.a, user.a);
    expect(
      await asApp(
        org.a,
        user.a,
        "DELETE FROM bricx.org_domains WHERE id = $1 RETURNING id",
        [id],
      ),
    ).toHaveLength(0);
    expect((await statusOf(id))?.status).toBe("pending");
    const [policies] = await asAdmin<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'bricx' AND tablename = 'org_domains' AND cmd IN ('DELETE', 'ALL')",
    );
    expect(policies?.n).toBe(0);
  });

  test("the CHECKs: token, domain shape, status and end reason pairs", async () => {
    const insert = (domain: string, token: string) =>
      adminState(
        `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by, created_at, updated_at, expires_at, next_check_at)
         VALUES ($1, $2, $3, $4, $5, now(), now(), now() + interval '1 day', now())`,
        [nextId(), org.a, domain, token, user.a],
      );
    expect(await insert("Upper.example.com", TOKEN)).toBe(CHECK);
    expect(await insert("nodot", TOKEN)).toBe(CHECK);
    expect(await insert("a..b.com", TOKEN)).toBe(CHECK);
    expect(await insert(`${"a".repeat(229)}.com`, TOKEN)).toBe(CHECK);
    expect(await insert("ok.example.com", "short")).toBe(CHECK);
    expect(await insert("ok.example.com", `${TOKEN.slice(0, 42)}=`)).toBe(
      CHECK,
    );
    const id = await claim(org.a, user.a);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'expired', ended_at = now(), next_check_at = NULL WHERE id = $1",
        [id],
      ),
    ).toBe(CHECK);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', next_check_at = NULL WHERE id = $1",
        [id],
      ),
    ).toBe(CHECK);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET release_pending = true WHERE id = $1",
        [id],
      ),
    ).toBe(CHECK);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET failed_checks = 1 WHERE id = $1",
        [id],
      ),
    ).toBe(CHECK);
  });
});

describe("the guard (P606E, condition 1)", () => {
  test("a claim starts pending with clean bookkeeping", async () => {
    const insert = (extra: string) =>
      adminState(
        `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by, created_at, updated_at, expires_at, next_check_at${extra === "" ? "" : `, ${extra.split("=")[0] ?? ""}`})
         VALUES ($1, $2, $3, $4, $5, now(), now(), now() + interval '1 day', now()${extra === "" ? "" : `, ${extra.split("=")[1] ?? ""}`})`,
        [nextId(), org.a, `g${String(n)}.example.com`, TOKEN, user.a],
      );
    expect(await insert("scheduled_checks=1")).toBe(GUARD);
    expect(await insert("manual_checks=1")).toBe(GUARD);
    expect(await insert("failed_checks=1")).toBe(GUARD);
    expect(
      await adminState(
        `INSERT INTO bricx.org_domains (id, org_id, domain, token, status, verified_at, created_by, created_at, updated_at, expires_at, next_check_at)
         VALUES ($1, $2, 'v.example.com', $3, 'verified', now(), $4, now(), now(), now() + interval '1 day', now())`,
        [nextId(), org.a, TOKEN, user.a],
      ),
    ).toBe(GUARD);
  });

  test("forward only: verified never goes back to pending (S10); failed never to verified", async () => {
    const id = await claim(org.a, user.a);
    await app.withTx(ctx(org.a, user.a), (tx) =>
      verifyClaim(tx, id, {
        scheduledChecks: 1,
        nextCheckAtMs: Date.now() + DAY,
      }),
    );
    expect((await statusOf(id))?.status).toBe("verified");
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET status = 'pending', verified_at = NULL WHERE id = $1",
        [id],
      ),
    ).toBe(GUARD);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET status = 'failed', end_reason = 'held_elsewhere', verified_at = NULL, ended_at = now(), next_check_at = NULL WHERE id = $1",
        [id],
      ),
    ).toBe(GUARD);
    const failed = await claim(org.a, user.a);
    await app.withTx(ctx(org.a, user.a), (tx) =>
      endClaim(tx, failed, {
        status: "failed",
        endReason: "held_elsewhere",
        releasePending: false,
        checked: true,
      }),
    );
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET status = 'verified', end_reason = NULL, verified_at = now(), ended_at = NULL, next_check_at = now() WHERE id = $1",
        [failed],
      ),
    ).toBe(GUARD);
  });

  test("identity never changes, even for the superuser", async () => {
    const id = await claim(org.a, user.a);
    for (const set of [
      "domain = 'moved.example.com'",
      `token = '${TOKEN.slice(1)}x'`,
      `org_id = '${org.b}'`,
      "expires_at = expires_at + interval '1 day'",
      "created_at = created_at - interval '1 day'",
      `created_by = '${user.b}'`,
    ]) {
      expect([
        set,
        await adminState(`UPDATE bricx.org_domains SET ${set} WHERE id = $1`, [
          id,
        ]),
      ]).toEqual([set, GUARD]);
    }
  });

  test("an ended claim changes only release_pending", async () => {
    const id = await claim(org.a, user.a);
    await app.withTx(ctx(org.a, user.a), (tx) =>
      endClaim(tx, id, {
        status: "removed",
        endReason: "removed_by_admin",
        releasePending: true,
        checked: false,
      }),
    );
    await app.withTx(ctx(org.a, user.a), (tx) =>
      setReleasePending(tx, id, false),
    );
    expect(await statusOf(id)).toEqual({
      status: "removed",
      end_reason: "removed_by_admin",
      release_pending: false,
    });
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET failed_checks = 1, first_failed_at = now() WHERE id = $1",
        [id],
      ),
    ).toBe(GUARD);
    expect(
      await adminState(
        "UPDATE bricx.org_domains SET last_checked_at = now() WHERE id = $1",
        [id],
      ),
    ).toBe(GUARD);
  });

  test("expiry at the DATABASE clock: refused one ms early, allowed at expires_at exactly; a claim at its expires_at cannot be verified (DW7, S13)", async () => {
    const admin = await pg18.admin();
    try {
      const atBoundary = async (
        offsetMs: number,
        set: string,
      ): Promise<string> => {
        const id = nextId();
        await admin.query("BEGIN");
        try {
          await admin.query(
            `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by, created_at, updated_at, expires_at, next_check_at)
             VALUES ($1, $2, $3, $4, $5, now() - interval '7 days', now() - interval '7 days',
               now() + make_interval(secs => $6::double precision / 1000), now() - interval '1 minute')`,
            [
              id,
              org.a,
              `edge${id.slice(-8)}.example.com`,
              TOKEN,
              user.a,
              offsetMs,
            ],
          );
          await admin.query(
            `UPDATE bricx.org_domains SET ${set} WHERE id = $1`,
            [id],
          );
          return "none";
        } catch (error) {
          return (error as { code?: string }).code ?? "error";
        } finally {
          await admin.query("ROLLBACK");
        }
      };
      const expire =
        "status = 'failed', end_reason = 'expired', ended_at = now(), next_check_at = NULL";
      const verify = "status = 'verified', verified_at = now()";
      expect(await atBoundary(1, expire)).toBe(GUARD);
      expect(await atBoundary(0, expire)).toBe("none");
      expect(await atBoundary(-1, expire)).toBe("none");
      expect(await atBoundary(0, verify)).toBe(GUARD);
      expect(await atBoundary(1, verify)).toBe("none");
      // Other end reasons never wait for the clock.
      expect(
        await atBoundary(
          DAY,
          "status = 'failed', end_reason = 'held_elsewhere', ended_at = now(), next_check_at = NULL",
        ),
      ).toBe("none");
    } finally {
      await admin.end();
    }
  });
});

describe("one open claim per org and domain (DW15)", () => {
  test("23505 within the org; another org may hold the same domain pending; a removal frees it", async () => {
    const domain = "shared.example.com";
    const first = await claim(org.a, user.a, { domain });
    expect(await sqlStateOf(() => claim(org.a, user.a, { domain }))).toBe(
      UNIQUE,
    );
    expect(await sqlStateOf(() => claim(org.b, user.b, { domain }))).toBe(
      "none",
    );
    await app.withTx(ctx(org.a, user.a), async (tx) => {
      expect(await openClaimExists(tx, org.a, domain)).toBe(true);
      expect(
        await endClaim(tx, first, {
          status: "removed",
          endReason: "removed_by_admin",
          releasePending: true,
          checked: false,
        }),
      ).toBe(true);
      expect(await openClaimExists(tx, org.a, domain)).toBe(false);
    });
    expect(await sqlStateOf(() => claim(org.a, user.a, { domain }))).toBe(
      "none",
    );
  });
});

describe("the shared statements (@bricx/db/domains)", () => {
  test("readClaim: ms instants and the database clock; recordCheck and verifyClaim; lockClaimKey serialises", async () => {
    const id = await claim(org.a, user.a);
    const row = await app.withTx(ctx(org.a, user.a), async (tx) => {
      await lockClaimKey(tx, org.a, "x.example.com");
      return readClaim(tx, id, true);
    });
    expect(row).toMatchObject({
      id,
      orgId: org.a,
      status: "pending",
      token: TOKEN,
      scheduledChecks: 0,
      failedChecks: 0,
      releasePending: false,
    });
    expect(Math.abs((row?.nowMs ?? 0) - Date.now())).toBeLessThan(60_000);
    const next = (row?.nowMs ?? 0) + HOUR;
    await app.withTx(ctx(org.a, user.a), (tx) =>
      recordCheck(tx, id, {
        scheduledChecks: 2,
        nextCheckAtMs: next,
        failedChecks: 0,
        firstFailedAtMs: null,
      }),
    );
    const after = await app.withTx(ctx(org.a, user.a), (tx) =>
      readClaim(tx, id, false),
    );
    expect(after).toMatchObject({ scheduledChecks: 2, nextCheckAtMs: next });
    expect(after?.lastCheckedAtMs).not.toBeNull();
    expect(
      await app.withTx(ctx(org.b, user.b), (tx) => readClaim(tx, id, false)),
    ).toBeUndefined();
  });

  test("endOrgDomains: pending -> failed, verified -> released, org_archived, release owed; other orgs untouched", async () => {
    const pending = await claim(org.b, user.b);
    const verified = await claim(org.b, user.b);
    await app.withTx(ctx(org.b, user.b), (tx) =>
      verifyClaim(tx, verified, {
        scheduledChecks: 0,
        nextCheckAtMs: Date.now() + DAY,
      }),
    );
    const other = await claim(org.a, user.a);
    const ended = await app.withTx(ctx(org.b, user.b), (tx) =>
      endOrgDomains(tx, { orgId: org.b, now: new Date().toISOString() }),
    );
    const byId = new Map(ended.map((e) => [e.id, e.was]));
    expect(byId.get(pending)).toBe("pending");
    expect(byId.get(verified)).toBe("verified");
    expect(await statusOf(pending)).toEqual({
      status: "failed",
      end_reason: "org_archived",
      release_pending: true,
    });
    expect(await statusOf(verified)).toEqual({
      status: "released",
      end_reason: "org_archived",
      release_pending: true,
    });
    expect((await statusOf(other))?.status).toBe("pending");
  });
});

describe("app.domains_due() (condition 1)", () => {
  test("due checks, due re-checks and owed releases of every org; nothing early; bricx_relay only", async () => {
    const dueA = await claim(org.a, user.a, { nextMs: -5_000 });
    const early = await claim(org.a, user.a, { nextMs: HOUR });
    const recheck = await claim(org.b, user.b, { nextMs: HOUR });
    await app.withTx(ctx(org.b, user.b), (tx) =>
      verifyClaim(tx, recheck, {
        scheduledChecks: 1,
        nextCheckAtMs: Date.now() - 1000,
      }),
    );
    const owed = await claim(org.b, user.b, { nextMs: HOUR });
    await app.withTx(ctx(org.b, user.b), (tx) =>
      endClaim(tx, owed, {
        status: "removed",
        endReason: "removed_by_admin",
        releasePending: true,
        checked: false,
      }),
    );
    const due = await relay.withRelayTx((tx) => domainsDue(tx, 100));
    const kinds = new Map(due.map((d) => [d.id, d.kind]));
    expect(kinds.get(dueA)).toBe("check");
    expect(kinds.get(recheck)).toBe("check");
    expect(kinds.get(owed)).toBe("release");
    expect(kinds.has(early)).toBe(false);
    expect(due.find((d) => d.id === owed)).toEqual({
      id: owed,
      orgId: org.b,
      createdBy: user.b,
      kind: "release",
    });
    const limited = await relay.withRelayTx((tx) => domainsDue(tx, 1));
    expect(limited).toHaveLength(1);
    expect(
      await appState(org.a, user.a, "SELECT * FROM app.domains_due(10)"),
    ).toBe(DENIED);
  });

  test("at most 100 rows, whatever the limit asked", async () => {
    const admin = await pg18.admin();
    try {
      await admin.query("BEGIN");
      await admin.query(
        `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by, created_at, updated_at, expires_at, next_check_at)
         SELECT uuidv7(), $1, 'bulk' || g || '.example.com', $2, $3,
                now() - interval '1 hour', now() - interval '1 hour', now() + interval '1 day', now() - interval '1 minute'
         FROM generate_series(1, 105) g`,
        [org.a, TOKEN, user.a],
      );
      await admin.query("SET LOCAL ROLE bricx_relay");
      const { rows } = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.domains_due(100000)",
      );
      expect(rows[0]?.n).toBe(100);
      const none = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.domains_due(-5)",
      );
      expect(none.rows[0]?.n).toBe(0);
    } finally {
      await admin.query("ROLLBACK");
      await admin.end();
    }
  });

  test("a definer with a pinned search_path, no PUBLIC execute", async () => {
    const [fn] = await asAdmin<{
      definer: boolean;
      config: string;
      public: boolean;
      relay: boolean;
    }>(
      `SELECT prosecdef AS definer, proconfig::text AS config,
              has_function_privilege('public', oid, 'EXECUTE') AS public,
              has_function_privilege('bricx_relay', oid, 'EXECUTE') AS relay
       FROM pg_proc WHERE oid = 'app.domains_due(integer)'::regprocedure`,
    );
    expect(fn).toEqual({
      definer: true,
      config: '{"search_path=pg_catalog, pg_temp"}',
      public: false,
      relay: true,
    });
  });
});

describe("app.mfa_admin_keys() (D6, DW11)", () => {
  test("holds org.domain.manage.org", async () => {
    const [row] = await asAdmin<{ keys: string[] }>(
      "SELECT app.mfa_admin_keys() AS keys",
    );
    expect(row?.keys).toContain("org.domain.manage.org");
    expect(row?.keys).toHaveLength(16);
  });
});

describe("the auditor backfill (architect condition 3, ruling 4d)", () => {
  const rows = () =>
    asAdmin<{
      id: string;
      org_id: string;
      role_id: string;
      permission: string;
      revoked: boolean;
    }>(
      `SELECT id::text AS id, org_id::text AS org_id, role_id::text AS role_id,
              permission, revoked_at IS NOT NULL AS revoked
       FROM bricx.role_permissions ORDER BY id`,
    );

  test("every open auditor role of an existing org gains org.domain.read.org once; no other role, no archived auditor and no auditor already holding it changes", async () => {
    const after = await rows();
    const known = new Set(before.map((r) => r.id));
    const added = after.filter((r) => !known.has(r.id));
    expect(
      added.map((r) => [r.org_id, r.role_id, r.permission, r.revoked]),
    ).toEqual([[org.a, seeded.auditorA, AUDITOR_KEY, false]]);
    // Nothing that was there changed.
    expect(
      after
        .filter((r) => known.has(r.id))
        .map((r) => ({
          id: r.id,
          role_id: r.role_id,
          permission: r.permission,
        })),
    ).toEqual(before);
    for (const roleId of [
      seeded.viewerA,
      seeded.customA,
      seeded.auditorArchivedB,
    ]) {
      expect(
        after.filter(
          (r) => r.role_id === roleId && r.permission === AUDITOR_KEY,
        ),
      ).toEqual([]);
    }
    expect(
      after.filter(
        (r) =>
          r.role_id === seeded.auditorHoldingC && r.permission === AUDITOR_KEY,
      ),
    ).toHaveLength(1);
  });

  test("the temporary policy is dropped: bricx_owner keeps no INSERT policy on role_permissions", async () => {
    const policies = await asAdmin<{ name: string }>(
      `SELECT policyname AS name FROM pg_policies
       WHERE schemaname = 'bricx' AND tablename = 'role_permissions'
         AND policyname LIKE '%backfill%'`,
    );
    expect(policies).toEqual([]);
  });

  test("the backfill statements run again as bricx_owner add nothing", async () => {
    const statements = await backfillStatements();
    const count = async () =>
      (await rows()).filter((r) => r.permission === AUDITOR_KEY).length;
    const held = await count();
    const owner = new pg.Client({
      connectionString: urlFor("bricx_owner").reveal(),
    });
    await owner.connect();
    try {
      for (const statement of statements) await owner.query(statement);
    } finally {
      await owner.end();
    }
    expect(await count()).toBe(held);
    const policies = await asAdmin<{ name: string }>(
      `SELECT policyname AS name FROM pg_policies
       WHERE schemaname = 'bricx' AND tablename = 'role_permissions'
         AND policyname LIKE '%backfill%'`,
    );
    expect(policies).toEqual([]);
  });
});
