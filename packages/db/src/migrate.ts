// The migrator (P4-02, ADR 0052). drizzle-orm's own migrator always runs
// CREATE SCHEMA IF NOT EXISTS, which bricx_owner may not (no CREATE on the
// database), so this one applies drizzle-kit's output itself:
//
// - only as bricx_owner (checked first), into schemas the bootstrap made;
// - under a session advisory lock, so concurrent runs serialise and the
//   later one finds nothing to do;
// - one transaction per migration: its statements and its history row
//   commit together or not at all;
// - history in bricx_migrations.applied (idx, tag, sha256, applied_at);
// - refusing, before anything runs, an applied migration that was
//   removed, moved or edited, or a new one below the highest applied idx;
// - refusing, inside each migration's transaction (so it rolls back), a
//   table without ENABLE + FORCE ROW LEVEL SECURITY, a SECURITY DEFINER
//   function without a pinned search_path (P4-04, ADR 0054, rls-guard.ts)
//   or that PUBLIC may execute (P5-02, ADR 0062), an
//   append-only table bricx_app may change, or a table in publication
//   powersync that powersync_repl may not read (P4-09, ADR 0059).
// P6-01 (ADR 0071): migrateDirectory() runs the same engine for the global
// directory's database: directory_owner only, history in
// directory_migrations, and the directory guard (FORCE RLS on every table
// in schema directory, no SECURITY DEFINER function, no PUBLIC privilege).
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { SecretUrl } from "./database.js";
import { type Migration, readMigrations } from "./journal.js";
import { MigrationError } from "./migration-error.js";
import {
  APPEND_ONLY_TABLES,
  GLOBAL_TABLES,
  OWNER_POLICY_TABLES,
} from "./rls-guard.js";

export { MigrationError, type MigrationErrorCode } from "./migration-error.js";
export type { SecretUrl } from "./database.js";

/** This package's migrations folder (drizzle-kit's `out`). */
export const MIGRATIONS_DIR = fileURLToPath(
  new URL("../migrations", import.meta.url),
);

/** The role every migration runs as (ADR 0035). */
export const MIGRATION_ROLE = "bricx_owner";

/** The global directory's migrations folder (P6-01, ADR 0071). */
export const DIRECTORY_MIGRATIONS_DIR = fileURLToPath(
  new URL("../directory-migrations", import.meta.url),
);

/** The role every directory migration runs as (P6-01, ADR 0071). */
export const DIRECTORY_MIGRATION_ROLE = "directory_owner";

/** pg_advisory_lock key: hashtext('bricx_migrations'), fixed. */
const LOCK_KEY = "hashtext('bricx_migrations')";

export interface MigrateResult {
  /** Tags applied by this run, in order. */
  readonly applied: readonly string[];
  /** How many were already applied before this run. */
  readonly alreadyApplied: number;
}

export interface MigrateOptions {
  /** Bound on connecting, in milliseconds (default 10 s). */
  readonly connectTimeoutMs?: number;
}

interface AppliedRow {
  idx: number;
  tag: string;
  sha256: string;
}

/**
 * What differs between the cell's migrator and the directory's (P6-01,
 * ADR 0071): the one role allowed, the schema holding the history (made
 * by the bootstrap, owned by that role), the advisory lock and the guard
 * run inside each migration's transaction. Fixed values only: nothing
 * here comes from input.
 */
interface Profile {
  readonly role: string;
  readonly historySchema: "bricx_migrations" | "directory_migrations";
  readonly lockKey: string;
  readonly guard: (client: pg.Client) => Promise<GuardProblem | undefined>;
}

const historyDdl = (schema: Profile["historySchema"]) =>
  `CREATE TABLE IF NOT EXISTS ${schema}.applied (
  idx integer PRIMARY KEY,
  tag text NOT NULL UNIQUE,
  sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/** The SQLSTATE and server message of a driver error, if it has them. */
function serverError(error: unknown): { sqlState?: string; message?: string } {
  if (typeof error !== "object" || error === null) return {};
  const code = "code" in error ? error.code : undefined;
  const message = "message" in error ? error.message : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
    ? { sqlState: code, ...(typeof message === "string" ? { message } : {}) }
    : {};
}

/** Which pending migrations to run, or the refusal. */
export function plan(
  migrations: readonly Migration[],
  applied: readonly AppliedRow[],
): readonly Migration[] {
  const byTag = new Map(migrations.map((m) => [m.tag, m]));
  for (const row of applied) {
    const migration = byTag.get(row.tag);
    if (migration === undefined) {
      throw new MigrationError("applied_migration_removed", { tag: row.tag });
    }
    if (migration.idx !== row.idx) {
      throw new MigrationError("applied_migration_reordered", { tag: row.tag });
    }
  }
  for (const row of applied) {
    if (byTag.get(row.tag)?.sha256 !== row.sha256) {
      throw new MigrationError("applied_migration_changed", { tag: row.tag });
    }
  }
  const done = new Set(applied.map((row) => row.tag));
  const highest = Math.max(-1, ...applied.map((row) => row.idx));
  const pending = migrations.filter((m) => !done.has(m.tag));
  const below = pending.find((m) => m.idx < highest);
  if (below !== undefined) {
    throw new MigrationError("gap_fill", { tag: below.tag });
  }
  return pending;
}

async function connect(url: SecretUrl, timeoutMs: number): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: url.reveal(),
    connectionTimeoutMillis: timeoutMs,
  });
  // A dropped connection emits here; the pending query rejects with it.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch {
    await client.end().catch(() => undefined);
    throw new MigrationError("database_unavailable");
  }
  return client;
}

/**
 * Runs `sql`. A server error (a SQLSTATE outside the connection classes 08
 * and 57P) becomes database_error with its SQLSTATE and message; anything
 * else (a dropped connection) becomes database_unavailable, no detail.
 */
async function query<R extends pg.QueryResultRow>(
  client: pg.Client,
  sql: string,
): Promise<R[]> {
  try {
    return (await client.query<R>(sql)).rows;
  } catch (error) {
    const { sqlState, message } = serverError(error);
    if (
      sqlState === undefined ||
      sqlState.startsWith("08") ||
      sqlState.startsWith("57P")
    ) {
      throw new MigrationError("database_unavailable");
    }
    throw new MigrationError("database_error", {
      sqlState,
      ...(message === undefined ? {} : { serverMessage: message }),
    });
  }
}

export interface GuardProblem {
  readonly code:
    | "tenant_rls_missing"
    | "definer_search_path"
    | "definer_public_execute"
    | "owner_policy_unlisted"
    | "append_only_writable"
    | "publication_without_grant"
    | "definer_forbidden"
    | "public_table_privilege";
  /** schema.table, or schema.function(argument types). */
  readonly relation: string;
}

const TABLES = `
  SELECT n.nspname || '.' || c.relname AS relation
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('bricx', 'app')
    AND c.relkind IN ('r', 'p', 'm', 'f')
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
    AND NOT (n.nspname || '.' || c.relname) = ANY ($1::text[])
  ORDER BY 1 LIMIT 1`;

// A SECURITY DEFINER function bricx_owner owns whose search_path is not
// pinned: unset, or naming any schema but pg_catalog, pg_temp, bricx and
// app (bricx_owner's own), so never public or "$user" (P5-02, owner
// condition 3).
const DEFINERS = `
  SELECT n.nspname || '.' || p.proname
         || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS relation
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  LEFT JOIN LATERAL (
    SELECT substr(s, length('search_path=') + 1) AS path
    FROM unnest(p.proconfig) AS s WHERE s LIKE 'search\\_path=%'
  ) sp ON true
  WHERE p.prosecdef
    AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    AND (sp.path IS NULL
         OR EXISTS (SELECT 1 FROM unnest(string_to_array(sp.path, ',')) AS e
                    WHERE btrim(btrim(e), '"')
                          NOT IN ('pg_catalog', 'pg_temp', 'bricx', 'app', '')))
  ORDER BY 1 LIMIT 1`;

// A SECURITY DEFINER function bricx_owner owns that PUBLIC may EXECUTE:
// an explicit grant, or the default ACL (proacl NULL) that includes
// PUBLIC (P5-02, owner condition 3).
const DEFINERS_PUBLIC = `
  SELECT n.nspname || '.' || p.proname
         || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS relation
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prosecdef
    AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    AND (p.proacl IS NULL
         OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) AS a
                    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))
  ORDER BY 1 LIMIT 1`;

// A policy on a table in schema bricx or app that applies to bricx_owner
// (named, or PUBLIC) and whose USING or WITH CHECK is `true`, on a
// table and command not listed as "schema.table:COMMAND" (P5-05, owner
// condition 4, ADR 0066). Permissive or restrictive alike: an owner
// policy with no row condition is never written by accident.
const OWNER_POLICY_UNLISTED = `
  SELECT n.nspname || '.' || c.relname AS relation
  FROM pg_policy p
  JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('bricx', 'app')
    AND (0 = ANY (p.polroles)
         OR (SELECT oid FROM pg_roles WHERE rolname = 'bricx_owner') = ANY (p.polroles))
    AND (pg_get_expr(p.polqual, p.polrelid) = 'true'
         OR pg_get_expr(p.polwithcheck, p.polrelid) = 'true')
    AND NOT (n.nspname || '.' || c.relname || ':'
             || CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT'
                              WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE'
                              ELSE 'ALL' END) = ANY ($1::text[])
  ORDER BY 1 LIMIT 1`;

// An append-only table (listed, and existing) that bricx_app may change.
const APPEND_ONLY_WRITABLE = `
  SELECT t AS relation
  FROM unnest($1::text[]) AS t
  WHERE to_regclass(t) IS NOT NULL
    AND (has_any_column_privilege('bricx_app', to_regclass(t), 'UPDATE')
         OR has_table_privilege('bricx_app', to_regclass(t), 'DELETE')
         OR has_table_privilege('bricx_app', to_regclass(t), 'TRUNCATE'))
  ORDER BY 1 LIMIT 1`;

// A table in publication powersync that powersync_repl may not SELECT.
// The publication's relations come from pg_get_publication_tables() and
// the privilege is checked by oid: through the pg_publication_tables view
// and the name form, the planner could evaluate has_table_privilege() on
// every pg_class row before the join, and the name lookup then fails on
// pg_toast relations as bricx_owner (plan-dependent, so it flaked; P5-02,
// test "under any join plan").
const PUBLISHED_WITHOUT_GRANT = `
  SELECT n.nspname || '.' || c.relname AS relation
  FROM pg_get_publication_tables('powersync') AS gpt
  JOIN pg_class c ON c.oid = gpt.relid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT has_table_privilege('powersync_repl', c.oid, 'SELECT')
  ORDER BY 1 LIMIT 1`;

/** OWNER_POLICY_TABLES as the guard's "schema.table:COMMAND" entries. */
function ownerPolicyEntries(
  tables: Readonly<Record<string, readonly string[]>>,
): string[] {
  return Object.entries(tables).flatMap(([table, commands]) =>
    commands.map((command) => `${table}:${command}`),
  );
}

/**
 * The migrator's RLS guard (P4-04, ADR 0054), run inside each migration's
 * transaction after its statements, so a refusal rolls it back. Every
 * table in schemas bricx and app, partitioned ones included, needs ENABLE
 * and FORCE ROW LEVEL SECURITY unless it is on GLOBAL_TABLES. Materialized
 * views and foreign tables cannot carry RLS, so they are refused unless
 * listed; plain views store no rows, and the tables they read keep their
 * FORCE policies, so they stay allowed. Every
 * SECURITY DEFINER function bricx_owner owns must pin its search_path
 * (pg_catalog, pg_temp, bricx and app only) and must not be executable by
 * PUBLIC (P5-02, owner condition 3). A policy for bricx_owner (or PUBLIC)
 * whose expression is `true` is allowed only on the tables and commands
 * in `ownerPolicies` (P5-05, owner condition 4, ADR 0066).
 * P4-09 (ADR 0059, owner conditions 1 and 2), from the catalog: no table
 * on `appendOnlyTables` that exists may be updated, deleted or truncated
 * by bricx_app, and every table in publication powersync must be
 * readable by powersync_repl (the catalog is the authority; the text
 * rules in scripts/guards.mjs only fail earlier).
 * Returns the first problem `client` sees, or undefined.
 */
export async function guardProblem(
  client: pg.Client,
  globalTables: readonly string[] = GLOBAL_TABLES,
  appendOnlyTables: readonly string[] = APPEND_ONLY_TABLES,
  ownerPolicies: Readonly<
    Record<string, readonly string[]>
  > = OWNER_POLICY_TABLES,
): Promise<GuardProblem | undefined> {
  const table = await client.query<{ relation: string }>(TABLES, [
    globalTables,
  ]);
  const t = table.rows[0];
  if (t !== undefined) {
    return { code: "tenant_rls_missing", relation: t.relation };
  }
  const definer = await client.query<{ relation: string }>(DEFINERS);
  const d = definer.rows[0];
  if (d !== undefined) {
    return { code: "definer_search_path", relation: d.relation };
  }
  const exposed = await client.query<{ relation: string }>(DEFINERS_PUBLIC);
  const e = exposed.rows[0];
  if (e !== undefined) {
    return { code: "definer_public_execute", relation: e.relation };
  }
  const owner = await client.query<{ relation: string }>(
    OWNER_POLICY_UNLISTED,
    [ownerPolicyEntries(ownerPolicies)],
  );
  const o = owner.rows[0];
  if (o !== undefined) {
    return { code: "owner_policy_unlisted", relation: o.relation };
  }
  const writable = await client.query<{ relation: string }>(
    APPEND_ONLY_WRITABLE,
    [appendOnlyTables],
  );
  const w = writable.rows[0];
  if (w !== undefined) {
    return { code: "append_only_writable", relation: w.relation };
  }
  const published = await client.query<{ relation: string }>(
    PUBLISHED_WITHOUT_GRANT,
  );
  const p = published.rows[0];
  if (p !== undefined) {
    return { code: "publication_without_grant", relation: p.relation };
  }
  return undefined;
}

// The directory guard (P6-01, ADR 0071): a table, partitioned table,
// materialized view or foreign table in schema directory without ENABLE
// and FORCE ROW LEVEL SECURITY (the history table lives in
// directory_migrations and is not checked);
const DIRECTORY_TABLES = `
  SELECT n.nspname || '.' || c.relname AS relation
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'directory'
    AND c.relkind IN ('r', 'p', 'm', 'f')
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
  ORDER BY 1 LIMIT 1`;

// any SECURITY DEFINER function the migrating role owns, except the
// domain claim functions of directory migration 0001 (P6-06d, ADR 0086,
// owner condition C6: directory_domain_writer executes them and holds no
// table right), each by its exact signature, only with the pinned
// search_path and only when PUBLIC cannot execute it;
export const DIRECTORY_ALLOWED_DEFINERS: readonly string[] = Object.freeze([
  "directory.claim_domain(p_domain text, p_org uuid)",
  "directory.release_domain(p_domain text, p_org uuid)",
]);
const DIRECTORY_DEFINERS = `
  SELECT n.nspname || '.' || p.proname
         || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS relation
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prosecdef
    AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    AND NOT (
      n.nspname || '.' || p.proname
        || '(' || pg_get_function_identity_arguments(p.oid) || ')'
        IN (${DIRECTORY_ALLOWED_DEFINERS.map((d) => `'${d}'`).join(", ")})
      AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      AND NOT has_function_privilege('public', p.oid, 'EXECUTE'))
  ORDER BY 1 LIMIT 1`;

// and any relation in schema directory with a privilege for PUBLIC.
const DIRECTORY_PUBLIC = `
  SELECT n.nspname || '.' || c.relname AS relation
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'directory'
    AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) AS a WHERE a.grantee = 0)
  ORDER BY 1 LIMIT 1`;

/**
 * The directory migrator's guard (P6-01, ADR 0071, owner condition C1),
 * run inside each migration's transaction after its statements, so a
 * refusal rolls it back. Returns the first problem `client` sees.
 */
export async function directoryGuardProblem(
  client: pg.Client,
): Promise<GuardProblem | undefined> {
  const checks = [
    [DIRECTORY_TABLES, "tenant_rls_missing"],
    [DIRECTORY_DEFINERS, "definer_forbidden"],
    [DIRECTORY_PUBLIC, "public_table_privilege"],
  ] as const;
  for (const [query, code] of checks) {
    const found = await client.query<{ relation: string }>(query);
    const row = found.rows[0];
    if (row !== undefined) return { code, relation: row.relation };
  }
  return undefined;
}

const CELL: Profile = {
  role: MIGRATION_ROLE,
  historySchema: "bricx_migrations",
  lockKey: LOCK_KEY,
  guard: (client) => guardProblem(client),
};

const DIRECTORY: Profile = {
  role: DIRECTORY_MIGRATION_ROLE,
  historySchema: "directory_migrations",
  lockKey: "hashtext('directory_migrations')",
  guard: directoryGuardProblem,
};

async function applyOne(
  client: pg.Client,
  migration: Migration,
  profile: Profile,
): Promise<void> {
  await query(client, "BEGIN");
  let statement = 0;
  try {
    for (const sql of migration.statements) {
      statement += 1;
      await client.query(sql);
    }
    statement = 0;
    const problem = await profile.guard(client);
    if (problem !== undefined) {
      throw new MigrationError(problem.code, {
        tag: migration.tag,
        relation: problem.relation,
      });
    }
    await client.query(
      `INSERT INTO ${profile.historySchema}.applied (idx, tag, sha256) VALUES ($1, $2, $3)`,
      [migration.idx, migration.tag, migration.sha256],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof MigrationError) throw error;
    const { sqlState, message } = serverError(error);
    throw new MigrationError("migration_failed", {
      tag: migration.tag,
      ...(statement > 0 ? { statement } : {}),
      ...(sqlState === undefined ? {} : { sqlState }),
      ...(message === undefined ? {} : { serverMessage: message }),
    });
  }
}

/**
 * Applies every pending migration in `folder` (default: this package's)
 * as bricx_owner. Throws MigrationError on any refusal or failure; the
 * URL is revealed only to the driver.
 */
export function migrate(
  url: SecretUrl,
  folder: string = MIGRATIONS_DIR,
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  return run(CELL, url, folder, options);
}

/**
 * Applies every pending migration in `folder` (default: the directory's)
 * to the global directory's database as directory_owner (P6-01, ADR 0071),
 * with the same history rules as migrate(), its history in
 * directory_migrations.applied and the directory guard. Any other role is
 * wrong_role before anything runs.
 */
export function migrateDirectory(
  url: SecretUrl,
  folder: string = DIRECTORY_MIGRATIONS_DIR,
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  return run(DIRECTORY, url, folder, options);
}

async function run(
  profile: Profile,
  url: SecretUrl,
  folder: string,
  options: MigrateOptions,
): Promise<MigrateResult> {
  const migrations = await readMigrations(folder);
  const client = await connect(url, options.connectTimeoutMs ?? 10_000);
  try {
    const [who] = await query<{ user: string; schema: string | null }>(
      client,
      `SELECT current_user AS user,
              (SELECT nspowner::regrole::text FROM pg_namespace
                WHERE nspname = '${profile.historySchema}') AS schema`,
    );
    if (who?.user !== profile.role) throw new MigrationError("wrong_role");
    if (who.schema !== profile.role) {
      throw new MigrationError("missing_schema");
    }
    await query(client, `SELECT pg_advisory_lock(${profile.lockKey})`);
    try {
      await query(client, historyDdl(profile.historySchema));
      const applied = await query<AppliedRow>(
        client,
        `SELECT idx, tag, sha256 FROM ${profile.historySchema}.applied ORDER BY idx`,
      );
      const pending = plan(migrations, applied);
      const done: string[] = [];
      for (const migration of pending) {
        await applyOne(client, migration, profile);
        done.push(migration.tag);
      }
      return { applied: done, alreadyApplied: applied.length };
    } finally {
      await client
        .query(`SELECT pg_advisory_unlock(${profile.lockKey})`)
        .catch(() => undefined);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
