// P6-08: two organisations in two cells are fully isolated (the P6 exit's
// "two orgs in two cells"; owner approval 2026-11-30, conditions 1-10).
// Two API instances (test/support/two-apis.ts), two cell databases and
// one directory. Each cell gets one organisation built through the real
// routes (a fixture row in every tenant and cell-level table), then:
// - tables: the cell's tables, read from pg_catalog, are exactly
//   TENANT_TABLES + SYSTEM_TENANT_TABLES + the pinned cell-level and
//   infrastructure lists, and each tenant and cell-level table holds a
//   row of the fixture (a new table cannot be missed);
// - route sweep (conditions 1, 2): the operations come from the live
//   OpenAPI document; guarded = those with a security requirement, the
//   public list is pinned. Each guarded operation refuses the other
//   cell's issuer (401). The other cell's ids go into every path
//   parameter, every id-like query field and every id-like body field
//   (derived from the request schema): 404 or a 422 at that field, never
//   a 2xx except the pinned special cases; the other cell's tables are
//   unchanged and this cell's change only where pinned. Both directions;
// - E1 slug routing: each slug resolves to its own cell through either
//   API; API B registering A's slug is refused by the directory and A's
//   resolve is unchanged;
// - E2 invitation token: a token names its cell; the other cell answers
//   the uniform 202 (activate, nothing written) and 404 (accept) with an
//   other_cell log line; the token's own cell accepts it;
// - E3 domain contest through the real routes: both orgs claim the same
//   domain; the worker's check is stood in for with @bricx/db's exported
//   statements only (decision D2(a); the real checker is proven by DW5
//   and the built-worker test): A verifies first, B's check then ends
//   held_elsewhere; B's read names no org of A; resolve answers cell A;
// - leak scan (condition 3): to_jsonb(row)::text of every row of every
//   table on each cell holds none of the values only the other cell has
//   (ids, e-mails, slugs, subjects, token hashes, claim tokens); the
//   contest domain is shared on purpose; the directory is a registry of
//   pinned tables and columns only;
// - E4 (condition 4): with API B closed, cell B's Postgres has no session
//   of any API role; with cell B's Postgres STOPPED, API A answers its
//   whole sweep with the same statuses.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  endClaim,
  lockClaimKey,
  readClaim,
  verifyClaim,
} from "@bricx/db/domains";
import {
  hashInvitationSecret,
  invitationTokenOf,
  mintInvitationToken,
  newInvitationSecret,
} from "@bricx/db/invitations";
import { SYSTEM_TENANT_TABLES, TENANT_TABLES } from "@bricx/db/rls";
import { recordSodAction } from "@bricx/db/sod";
import { ROLES } from "@bricx/permissions/roles";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildOpenApiDocument } from "../src/openapi/document.js";
import { seedId } from "./support/auth.js";
import {
  type CellApi,
  type Res,
  type TwoApis,
  call,
  startTwoApis,
} from "./support/two-apis.js";

const HOOK_MS = 600_000;
const TEST_MS = 300_000;
const DAY = 86_400_000;
const METHODS = ["get", "put", "post", "delete", "patch"] as const;

/** The domain both organisations claim (E3): shared on purpose. */
const CONTEST = "p608-contest.example.org";

/**
 * Cell-level tables (no org_id: a user, their devices, the per-user org
 * creation attempts). Each must hold a fixture row and pass the leak scan.
 */
const CELL_LEVEL_TABLES = [
  "bricx.devices",
  "bricx.org_create_attempts",
  "bricx.users",
] as const;

/** Tables that are neither tenant nor cell data: the migration journal and PostGIS's reference table. */
const INFRASTRUCTURE_TABLES: Readonly<Record<string, string>> = {
  "bricx_migrations.applied": "the migration journal",
  "extensions.spatial_ref_sys": "PostGIS's spatial reference systems",
};

/**
 * A module pnpm new-module scaffolded and nobody has written yet (P4-09,
 * scripts/new-module.mjs; the new-module selftest makes one): its
 * controller and table still open with the template's header. Its routes
 * and its table wait for that module's own task, which classifies them
 * here (as boot-consumers.test.ts waits for its topic); any other route or
 * table without a classification fails. The table stays in the catalog
 * check and the leak scan.
 */
const repoRoot = path.resolve(import.meta.dirname, "../../..");
/** The controller's first line as the template writes it: "<Name>' routes (P4-09, ADR 0059), under /v1/<name>:". */
const TEMPLATE_HEADER =
  /^\/\/ [A-Z][A-Za-z]*' routes \(P4-09, ADR 0059\), under (\/v1\/[a-z0-9-]+):$/;
const scaffolded: readonly { route: string; table: string }[] = readdirSync(
  path.join(repoRoot, "apps/api/src/modules"),
)
  .filter((name) => name !== "_template")
  .filter((name) => {
    const snake = name.replaceAll("-", "_");
    const controller = path.join(
      repoRoot,
      `apps/api/src/modules/${name}/${name}.controller.ts`,
    );
    const schema = path.join(repoRoot, `packages/db/src/schema/${name}.ts`);
    return (
      existsSync(controller) &&
      existsSync(schema) &&
      TEMPLATE_HEADER.exec(
        readFileSync(controller, "utf8").split("\n", 1)[0] ?? "",
      )?.[1] === `/v1/${name}` &&
      readFileSync(schema, "utf8").startsWith(
        `// The ${snake} table (P4-09, ADR 0059)`,
      )
    );
  })
  .map((name) => ({
    route: `/v1/${name}`,
    table: `bricx.${name.replaceAll("-", "_")}`,
  }));
const isScaffoldedRoute = (route: string) =>
  scaffolded.some((m) => route === m.route || route.startsWith(`${m.route}/`));

/** The public operations (condition 2: the only pinned list besides special cases). */
const PUBLIC_OPERATIONS = [
  "GET /health/live",
  "GET /health/ready",
  "GET /v1/directory/resolve",
  "POST /v1/invitations/activate",
];

/** The directory is a registry: exactly these tables and columns (condition 3). */
const DIRECTORY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  "directory.blocked_domains": ["domain"],
  "directory.cells": ["api_base_url", "created_at", "id", "keycloak_url"],
  "directory.org_directory": ["cell_id", "created_at", "org_id", "org_slug"],
  "directory.org_email_domains": [
    "created_at",
    "domain",
    "org_id",
    "verified_at",
  ],
};

/** Text columns whose values identify a cell's people and orgs (uuid and bytea columns are always searched). */
const IDENTIFYING_TEXT_COLUMNS = new Set([
  "domain",
  "email",
  "email_normalised",
  "keycloak_sub",
  "legal_name",
  "slug",
  "token",
]);

interface Person {
  readonly sub: string;
  readonly userId: string;
  readonly email: string;
}

interface Fixture {
  readonly api: CellApi;
  readonly tag: "a" | "b";
  readonly slug: string;
  readonly legalName: string;
  readonly orgId: string;
  readonly owner: Person;
  readonly member: Person;
  readonly memberRole: string;
  readonly adminRole: string;
  readonly engineerRole: string;
  readonly customRole: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly siteId: string;
  readonly projectMemberId: string;
  readonly grantId: string;
  readonly invitationId: string;
  /** A pending invitation's token, never used in its own cell before E2. */
  readonly pendingToken: string;
  readonly pendingInvitationId: string;
  readonly pendingInvitee: Person;
  readonly batchId: string;
  readonly transferId: string;
  readonly domainId: string;
  readonly claimToken: string;
  /** The idempotency key of the contest claim's request. */
  readonly claimKey: string;
  readonly batchEmail: string;
  readonly deviceId: string;
  readonly sessionId: string;
}

let two: TwoApis;
let A: Fixture;
let B: Fixture;
let keys = 0;
const key = (tag: string) => {
  keys += 1;
  return `p608-${tag}-${String(keys).padStart(8, "0")}`;
};

const json = (res: Res): Record<string, unknown> =>
  JSON.parse(res.body) as Record<string, unknown>;
const idOf = (res: Res): string => {
  const id = json(res).id;
  if (typeof id !== "string") throw new Error(`no id in ${res.body}`);
  return id;
};
function ok(res: Res, status: number, what: string): Res {
  if (res.statusCode !== status) {
    throw new Error(`${what}: ${String(res.statusCode)} ${res.body}`);
  }
  return res;
}

async function one<R extends Record<string, unknown>>(
  api: CellApi,
  text: string,
  params: unknown[],
): Promise<R> {
  const [row] = await api.admin<R>(text, params);
  if (row === undefined) throw new Error(`no row: ${text}`);
  return row;
}

const userIdOf = async (api: CellApi, sub: string) =>
  (
    await one<{ id: string }>(
      api,
      "SELECT id::text FROM bricx.users WHERE keycloak_sub = $1",
      [sub],
    )
  ).id;

const roleOf = async (api: CellApi, orgId: string, systemKey: string) =>
  (
    await one<{ id: string }>(
      api,
      "SELECT id::text FROM bricx.roles WHERE org_id = $1 AND system_key = $2",
      [orgId, systemKey],
    )
  ).id;

/** The worker's send step for invitation `id`: a known secret, its hash stored. */
async function mint(api: CellApi, id: string): Promise<string> {
  const row = await one<{
    org_id: string;
    invited_by: string;
    send_seq: number;
  }>(
    api,
    "SELECT org_id::text, invited_by::text, send_seq FROM bricx.invitations WHERE id = $1",
    [id],
  );
  const secret = newInvitationSecret();
  const minted = await api.worker.withTx(
    { orgId: row.org_id, userId: row.invited_by, projectIds: [] },
    (tx) =>
      mintInvitationToken(tx, {
        id,
        sendSeq: row.send_seq,
        hash: hashInvitationSecret(secret),
        now: new Date().toISOString(),
      }),
  );
  if (minted === undefined) throw new Error("not minted");
  return invitationTokenOf(api.id, secret);
}

/** One organisation in `api`'s cell with a row in every table, through the real routes. */
async function buildFixture(api: CellApi, tag: "a" | "b"): Promise<Fixture> {
  const slug = `p608-org-${tag}`;
  const legalName = `P608 Cell ${tag.toUpperCase()} Ltd`;
  const mail = (who: string) => `p608-${who}-${tag}@cell-${tag}.example.org`;
  const ownerSub = `p608-${tag}-owner`;
  const created = ok(
    await call(api, ownerSub, "POST", "/v1/organizations", {
      idempotencyKey: key(tag),
      body: {
        slug,
        legalName,
        country: "SL",
        defaultCurrency: "SLE",
        defaultLanguage: "en",
        timezone: "Africa/Freetown",
      },
    }),
    201,
    "create org",
  );
  const orgId = idOf(created);
  const owner: Person = {
    sub: ownerSub,
    userId: await userIdOf(api, ownerSub),
    email: mail("owner"),
  };
  const as = (
    sub: string,
    method: string,
    url: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) =>
    call(api, sub, method, url, {
      org: orgId,
      ...(body === undefined ? {} : { body }),
      ...(method === "POST" ? { idempotencyKey: key(tag) } : {}),
      ...(headers === undefined ? {} : { headers }),
    });
  const memberRole = await roleOf(api, orgId, "viewer");
  const adminRole = await roleOf(api, orgId, "project_manager");
  const engineerRole = await roleOf(api, orgId, "site_engineer");

  // A member joins the way a person does: invited, minted, accepted.
  const memberSub = `p608-${tag}-member`;
  const invitationId = idOf(
    ok(
      await as(ownerSub, "POST", "/v1/invitations", {
        email: mail("member"),
        roleId: memberRole,
      }),
      201,
      "invite member",
    ),
  );
  api.emails.set(memberSub, mail("member"));
  ok(
    await call(api, memberSub, "POST", "/v1/invitations/accept", {
      body: { token: await mint(api, invitationId) },
    }),
    200,
    "accept",
  );
  const member: Person = {
    sub: memberSub,
    userId: await userIdOf(api, memberSub),
    email: mail("member"),
  };
  const membershipId = (
    await one<{ id: string }>(
      api,
      "SELECT id::text FROM bricx.memberships WHERE org_id = $1 AND user_id = $2",
      [orgId, member.userId],
    )
  ).id;

  const customRole = idOf(
    ok(
      await as(ownerSub, "POST", "/v1/roles", {
        key: `p608_${tag}_custom`,
        name: `P608 ${tag} custom`,
        permissions: [...ROLES.viewer].slice(0, 2),
      }),
      201,
      "custom role",
    ),
  );
  const projectId = idOf(
    ok(
      await as(ownerSub, "POST", "/v1/projects", {
        code: `P608-${tag.toUpperCase()}`,
        name: `P608 project ${tag}`,
      }),
      201,
      "project",
    ),
  );
  const siteId = idOf(
    ok(
      await as(ownerSub, "POST", `/v1/projects/${projectId}/sites`, {
        name: `P608 site ${tag}`,
      }),
      201,
      "site",
    ),
  );
  const projectMemberId = idOf(
    ok(
      await as(ownerSub, "POST", `/v1/projects/${projectId}/members`, {
        userId: member.userId,
        roleId: engineerRole,
        siteIds: [siteId],
      }),
      201,
      "project member",
    ),
  );
  const grantId = idOf(
    ok(
      await as(ownerSub, "POST", "/v1/access-grants", {
        userId: member.userId,
        permission: "org.session.read.org",
        reason: `P608 cover ${tag}`,
        expiresAt: new Date(Date.now() + DAY).toISOString(),
      }),
      201,
      "access grant",
    ),
  );
  ok(
    await as(ownerSub, "PATCH", "/v1/region-config", {
      invitationTtlHours: 72,
    }),
    200,
    "region config",
  );
  const batch = await as(ownerSub, "POST", "/v1/invitation-batches", {
    rows: [{ email: mail("batch"), roleId: memberRole }],
  });
  if (batch.statusCode !== 201 && batch.statusCode !== 202) {
    throw new Error(`batch: ${String(batch.statusCode)} ${batch.body}`);
  }
  const batchId = String(json(batch).batchId);
  const transferId = idOf(
    ok(
      await as(
        ownerSub,
        "POST",
        "/v1/organizations/current/ownership-transfers",
        {
          toUserId: member.userId,
          previousOwnerRoleId: adminRole,
          organisationName: legalName,
        },
      ),
      201,
      "ownership transfer",
    ),
  );
  const claimKey = key(tag);
  const claim = json(
    ok(
      await call(api, ownerSub, "POST", "/v1/domains", {
        org: orgId,
        idempotencyKey: claimKey,
        body: { domain: CONTEST },
      }),
      201,
      "domain claim",
    ),
  );
  const domainId = String(claim.id);
  const claimToken = (
    await one<{ token: string }>(
      api,
      "SELECT token FROM bricx.org_domains WHERE id = $1",
      [domainId],
    )
  ).token;
  const deviceId = seedId();
  ok(
    await as(
      member.sub,
      "POST",
      "/v1/devices",
      { id: deviceId, platform: "android", name: `P608 phone ${tag}` },
      { "x-device-id": deviceId },
    ),
    201,
    "device",
  );
  // The SoD history has no route of its own yet (finance is P9): one row
  // through @bricx/db's exported statement, as bricx_app in the org.
  await api.worker.withTx(
    { orgId, userId: owner.userId, projectIds: [projectId] },
    (tx) =>
      recordSodAction(tx, {
        chainId: seedId(),
        recordId: seedId(),
        recordType: "finance.payment",
        action: "request",
        actorId: owner.userId,
        projectId,
        at: new Date().toISOString(),
      }),
  );
  // A second invitee whose minted token E2 presents to the other cell.
  const inviteeSub = `p608-${tag}-invitee`;
  const pendingInvitationId = idOf(
    ok(
      await as(ownerSub, "POST", "/v1/invitations", {
        email: mail("invitee"),
        roleId: memberRole,
      }),
      201,
      "invite invitee",
    ),
  );
  const pendingToken = await mint(api, pendingInvitationId);
  api.emails.set(inviteeSub, mail("invitee"));
  // The invitee signs in with no org yet: a signed-in route provisions
  // the users row (an unknown token is then the uniform 404, nothing else
  // written).
  const signIn = await call(api, inviteeSub, "POST", "/v1/invitations/accept", {
    body: { token: "x" },
  });
  if (signIn.statusCode !== 404) {
    throw new Error(
      `invitee sign-in: ${String(signIn.statusCode)} ${signIn.body}`,
    );
  }
  const pendingInvitee: Person = {
    sub: inviteeSub,
    userId: await userIdOf(api, inviteeSub),
    email: mail("invitee"),
  };
  const sessionId = (
    await one<{ id: string }>(
      api,
      "SELECT id::text FROM bricx.sessions WHERE user_id = $1 AND org_id = $2 LIMIT 1",
      [member.userId, orgId],
    )
  ).id;
  return {
    api,
    tag,
    slug,
    legalName,
    orgId,
    owner,
    member,
    memberRole,
    adminRole,
    engineerRole,
    customRole,
    membershipId,
    projectId,
    siteId,
    projectMemberId,
    grantId,
    invitationId,
    pendingToken,
    pendingInvitationId,
    pendingInvitee,
    batchId,
    transferId,
    domainId,
    claimToken,
    claimKey,
    batchEmail: mail("batch"),
    deviceId,
    sessionId,
  };
}

/** Every base table of the cell database, schema-qualified, sorted. */
async function catalogTables(api: CellApi): Promise<string[]> {
  const rows = await api.admin<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_%'
      ORDER BY 1`,
    [],
  );
  return rows.map((r) => r.name);
}

const COVERED_TABLES = (): string[] =>
  [
    ...Object.keys(TENANT_TABLES),
    ...Object.keys(SYSTEM_TENANT_TABLES),
    ...CELL_LEVEL_TABLES,
  ].sort();

const quoted = (table: string) =>
  table
    .split(".")
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join(".");

/** One hash per covered table: every row's to_jsonb text, sorted. */
async function snapshot(api: CellApi): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const table of COVERED_TABLES()) {
    const row = await one<{ h: string }>(
      api,
      `SELECT md5(coalesce(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text), '')) AS h FROM ${quoted(table)} t`,
      [],
    );
    out.set(table, row.h);
  }
  return out;
}

const changed = (before: Map<string, string>, after: Map<string, string>) =>
  [...before.keys()].filter((t) => before.get(t) !== after.get(t)).sort();

/** The JSON-escaped form a value takes inside to_jsonb(row)::text. */
const needle = (value: string) => JSON.stringify(value).slice(1, -1);

/**
 * The identifying values in a cell: every uuid, every bytea (as to_jsonb
 * renders it, \x + hex) and the pinned identifying text columns of every
 * covered table.
 */
async function identifyingValues(api: CellApi): Promise<Set<string>> {
  const columns = await api.admin<{
    tbl: string;
    col: string;
    typ: string;
  }>(
    `SELECT table_schema || '.' || table_name AS tbl, column_name AS col, data_type AS typ
       FROM information_schema.columns
      WHERE table_schema || '.' || table_name = ANY($1::text[])`,
    [COVERED_TABLES()],
  );
  const values = new Set<string>();
  for (const { tbl, col, typ } of columns) {
    const ident = `"${col.replaceAll('"', '""')}"`;
    let expr: string | undefined;
    if (typ === "uuid") expr = `${ident}::text`;
    else if (typ === "bytea") expr = `'\\x' || encode(${ident}, 'hex')`;
    else if (typ === "text" && IDENTIFYING_TEXT_COLUMNS.has(col)) {
      expr = ident;
    }
    if (expr === undefined) continue;
    const rows = await api.admin<{ v: string }>(
      `SELECT DISTINCT ${expr} AS v FROM ${quoted(tbl)} WHERE ${ident} IS NOT NULL`,
      [],
    );
    for (const r of rows) values.add(r.v);
  }
  return values;
}

/** The needles found in any row of any covered table of `api`'s cell, by table. */
async function foundIn(
  api: CellApi,
  needles: readonly string[],
): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const table of COVERED_TABLES()) {
    const rows = await api.admin<{ n: string }>(
      `SELECT n FROM unnest($1::text[]) AS n
        WHERE EXISTS (SELECT 1 FROM ${quoted(table)} t WHERE strpos(to_jsonb(t)::text, n) > 0)`,
      [needles],
    );
    if (rows.length > 0) found[table] = rows.map((r) => r.n).sort();
  }
  return found;
}

// ---------------------------------------------------------------- OpenAPI

interface Operation {
  readonly label: string;
  readonly method: string;
  readonly path: string;
  readonly secured: boolean;
  readonly extensions: readonly string[];
  readonly pathParams: readonly string[];
  readonly queryParams: readonly string[];
  readonly bodyFields: readonly string[];
}

type JsonMap = Record<string, unknown>;
const isMap = (v: unknown): v is JsonMap =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function operationsOf(api: CellApi): Operation[] {
  const doc = buildOpenApiDocument(api.app);
  const schemas = isMap(doc.components) ? doc.components.schemas : undefined;
  const deref = (s: unknown): JsonMap => {
    if (isMap(s) && typeof s.$ref === "string" && isMap(schemas)) {
      const target = schemas[s.$ref.split("/").pop() ?? ""];
      return isMap(target) ? target : {};
    }
    return isMap(s) ? s : {};
  };
  /** Field paths of a schema: "a", "rows[].roleId". */
  const fields = (s: unknown, prefix = ""): string[] => {
    const schema = deref(s);
    const props = isMap(schema.properties) ? schema.properties : {};
    const out: string[] = [];
    for (const [name, raw] of Object.entries(props)) {
      const prop = deref(raw);
      out.push(`${prefix}${name}`);
      if (prop.type === "array" && isMap(prop.items)) {
        out.push(...fields(prop.items, `${prefix}${name}[].`));
      }
    }
    return out;
  };
  const out: Operation[] = [];
  const paths = isMap(doc.paths) ? doc.paths : {};
  for (const [route, item] of Object.entries(paths)) {
    if (!isMap(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!isMap(op)) continue;
      const params = Array.isArray(op.parameters)
        ? op.parameters.filter(isMap)
        : [];
      const content =
        isMap(op.requestBody) && isMap(op.requestBody.content)
          ? op.requestBody.content["application/json"]
          : undefined;
      out.push({
        label: `${method.toUpperCase()} ${route}`,
        method: method.toUpperCase(),
        path: route,
        secured: Array.isArray(op.security) && op.security.length > 0,
        extensions: Object.keys(op).filter((k) => k.startsWith("x-")),
        pathParams: params
          .filter((p) => p.in === "path")
          .map((p) => String(p.name)),
        queryParams: params
          .filter((p) => p.in === "query")
          .map((p) => String(p.name)),
        bodyFields: isMap(content) ? fields(content.schema) : [],
      });
    }
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}

/** A field or parameter that carries an id (condition 1: *Id, *Ids, uuid). */
const ID_LIKE = /(^id$|Id$|Ids$)/;
const leafOf = (field: string) => field.split(".").pop() ?? field;

/**
 * Which kind of the other cell's ids an id-like field takes; a new id-like
 * field fails the sweep until it is classified here.
 */
const FIELD_KIND: Readonly<Record<string, readonly (keyof Ids)[]>> = {
  userId: ["user"],
  toUserId: ["user"],
  roleId: ["role"],
  previousOwnerRoleId: ["role"],
  projectRoleId: ["role"],
  projectId: ["project"],
  scopeId: ["project"],
  siteId: ["site"],
  siteIds: ["site"],
};

/** Body fields that are ids the caller chooses (a new record's own id): not a reference. */
const OWN_ID_FIELDS: Readonly<Record<string, string>> = {
  "POST /v1/devices id":
    "the device's own id, chosen on the device (CLAUDE.md rule 6): a new device, never a reference to another cell's row",
};

/**
 * Id-like names that name no row of any cell: opaque references the
 * request stores as typed (the reason for each).
 */
const NOT_RECORD_IDS: Readonly<Record<string, string>> = {
  taxProfileId:
    "an opaque tax-profile reference (REFERENCE_ID_PATTERN) until P21: no table of either cell holds tax profiles, so no id of the other cell can be named",
};

interface Ids {
  readonly user: readonly string[];
  readonly role: readonly string[];
  readonly project: readonly string[];
  readonly site: readonly string[];
  readonly all: readonly string[];
}

const idsOf = (f: Fixture): Ids => ({
  user: [f.owner.userId, f.member.userId, f.pendingInvitee.userId],
  role: [f.memberRole, f.customRole],
  project: [f.projectId],
  site: [f.siteId],
  all: [
    f.orgId,
    f.owner.userId,
    f.member.userId,
    f.membershipId,
    f.memberRole,
    f.customRole,
    f.projectId,
    f.siteId,
    f.projectMemberId,
    f.grantId,
    f.invitationId,
    f.pendingInvitationId,
    f.batchId,
    f.transferId,
    f.domainId,
    f.deviceId,
    f.sessionId,
  ],
});

/** The caller's own valid value for a path parameter (the others stay valid while one is the other cell's). */
function ownPathValue(f: Fixture, route: string, param: string): string {
  if (param === "projectId") return f.projectId;
  if (param === "userId") return f.member.userId;
  if (route.startsWith("/v1/members/{id}")) return f.membershipId;
  if (route.startsWith("/v1/projects/{projectId}/members/")) {
    return f.projectMemberId;
  }
  if (route.startsWith("/v1/projects/{projectId}/sites/")) return f.siteId;
  throw new Error(`no own value for ${route} {${param}}`);
}

/** The caller's own record for a GET route's {id} (the own reads of the sweep). */
const OWN_GET_ID: Readonly<Record<string, (f: Fixture) => string>> = {
  "/v1/access-grants/{id}": (f) => f.grantId,
  "/v1/domains/{id}": (f) => f.domainId,
  "/v1/invitation-batches/{id}": (f) => f.batchId,
  "/v1/invitation-batches/{id}/rows": (f) => f.batchId,
  "/v1/invitations/{id}": (f) => f.invitationId,
  "/v1/members/{id}/activity": (f) => f.membershipId,
  "/v1/projects/{id}": (f) => f.projectId,
  "/v1/roles/{id}": (f) => f.customRole,
};

/** Values that would name the other cell's org, people or records in a response. */
const markersOf = (f: Fixture): string[] => [
  ...idsOf(f).all,
  f.slug,
  f.legalName,
  f.owner.sub,
  f.member.sub,
  f.member.email,
  f.batchEmail,
  f.claimToken,
];

/** Every guarded GET of `own`'s API with its own ids: 200, and nothing of the other cell in the body. */
function ownReadsOf(own: Fixture): Probe[] {
  return operationsOf(own.api)
    .filter(
      (op) => op.secured && op.method === "GET" && !isScaffoldedRoute(op.path),
    )
    .map((op) => {
      const id = OWN_GET_ID[op.path];
      return {
        label: `${op.label} own read`,
        method: op.method,
        url: op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
          if (name === "id" && id !== undefined) return id(own);
          return ownPathValue(own, op.path, name);
        }),
        value: "",
      };
    });
}

/**
 * A valid body for each operation that takes one, in the caller's own
 * values: the other cell's id replaces one field at a time, so the
 * refusal is about that id. A new operation with a body fails the sweep
 * until it has a template here.
 */
function templateBody(f: Fixture, label: string): JsonMap | undefined {
  const until = new Date(Date.now() + DAY).toISOString();
  const bodies: Record<string, JsonMap> = {
    "POST /v1/access-grants": {
      userId: f.member.userId,
      permission: "project.site.update.site",
      scopeId: f.projectId,
      siteId: f.siteId,
      reason: "p608 sweep",
      expiresAt: until,
    },
    "POST /v1/devices": { id: seedId(), platform: "android", name: "p608" },
    "POST /v1/domains": { domain: `sweep-${f.tag}.example.org` },
    "POST /v1/invitation-batches": {
      rows: [
        { email: `sweep-${f.tag}@cell.example.org`, roleId: f.memberRole },
      ],
    },
    "POST /v1/invitations": {
      email: `sweep-${f.tag}@cell.example.org`,
      roleId: f.memberRole,
      projectId: f.projectId,
      projectRoleId: f.engineerRole,
    },
    "POST /v1/invitations/accept": { token: "x" },
    "POST /v1/invitations/activate": { token: "x" },
    "PATCH /v1/members/{id}": { roleId: f.memberRole },
    "POST /v1/members/{id}/renew": { expiresAt: until, reason: "p608" },
    "POST /v1/members/{id}/suspend": { reason: "p608" },
    "POST /v1/organizations": {
      slug: `p608-sweep-${f.tag}`,
      legalName: "Sweep",
      country: "SL",
      defaultCurrency: "SLE",
      defaultLanguage: "en",
      timezone: "Africa/Freetown",
    },
    "PATCH /v1/organizations/current": { legalName: f.legalName },
    "POST /v1/organizations/current/ownership-transfers": {
      toUserId: f.member.userId,
      previousOwnerRoleId: f.adminRole,
      organisationName: f.legalName,
    },
    "POST /v1/organizations/current/ownership-transfers/{id}/accept": {
      organisationName: f.legalName,
    },
    "POST /v1/projects": { code: `SW-${f.tag}`, name: "Sweep" },
    "PATCH /v1/projects/{id}": { name: "Sweep" },
    "POST /v1/projects/{id}/status": { to: "active" },
    "POST /v1/projects/{projectId}/members": {
      userId: f.member.userId,
      roleId: f.engineerRole,
      siteIds: [f.siteId],
    },
    "PATCH /v1/projects/{projectId}/members/{id}": {
      roleId: f.engineerRole,
      siteIds: [f.siteId],
    },
    "POST /v1/projects/{projectId}/members/{id}/renew": {
      expiresAt: until,
      reason: "p608",
    },
    "POST /v1/projects/{projectId}/members/{id}/suspend": { reason: "p608" },
    "POST /v1/projects/{projectId}/sites": { name: "Sweep" },
    "PATCH /v1/projects/{projectId}/sites/{id}": { name: "Sweep" },
    "PATCH /v1/region-config": { invitationTtlHours: 72 },
    "PATCH /v1/region-config/projects/{projectId}": { units: "metric" },
    "POST /v1/roles": { key: `sweep_${f.tag}`, name: "Sweep", permissions: [] },
    "PATCH /v1/roles/{id}": { name: "Sweep" },
  };
  return bodies[label];
}

/** Sets `field` ("a" or "rows[].roleId") of a copy of `body` to `value`. */
function withField(body: JsonMap, field: string, value: string): JsonMap {
  const copy = structuredClone(body);
  const parts = field.split(".");
  let target: JsonMap = copy;
  for (const part of parts.slice(0, -1)) {
    const name = part.replace("[]", "");
    const list = target[name];
    if (!Array.isArray(list) || !isMap(list[0])) {
      throw new Error(`template has no ${field}`);
    }
    target = list[0];
  }
  const leaf = parts[parts.length - 1] ?? field;
  target[leaf] = leaf.endsWith("Ids") ? [value] : value;
  return copy;
}

/** The 422 issue path a field's refusal carries. */
const issuePathOf = (field: string): (string | number)[] =>
  field
    .split(".")
    .flatMap((p) => (p.endsWith("[]") ? [p.slice(0, -2), 0] : [p]));

interface Probe {
  readonly label: string;
  readonly method: string;
  readonly url: string;
  readonly body?: JsonMap;
  /** The 422 issue path that counts as a refusal of the probed id. */
  readonly field?: (string | number)[];
  /** The other cell's id this probe carries. */
  readonly value: string;
}

/** The same probe with a fresh id that no cell ever held instead of the other cell's. */
function controlOf(p: Probe): Probe {
  const fresh = seedId();
  return {
    ...p,
    label: `${p.label} (control)`,
    url: p.url.replaceAll(p.value, fresh),
    ...(p.body === undefined
      ? {}
      : {
          body: JSON.parse(
            JSON.stringify(p.body).replaceAll(p.value, fresh),
          ) as JsonMap,
        }),
    value: fresh,
  };
}

/**
 * Special cases of the sweep (condition 2): probes (by label prefix)
 * whose answer is not 404 or a 422 at the probed field, the exact answer
 * (status and body, without traceId) and why. Each is also sent with a
 * fresh id no cell ever held instead of the other cell's: the answer must
 * be the same, so it says nothing about the other cell.
 */
const SPECIAL: Readonly<
  Record<
    string,
    {
      status: number;
      /** The exact body; or, for a 422, the issue path it must carry. */
      body?: unknown;
      issuePath?: readonly string[];
      reason: string;
    }
  >
> = {
  "POST /v1/access-grants body scopeId=": {
    status: 422,
    issuePath: ["siteId"],
    reason:
      "a site key's site is checked inside the scope project (P6-05 C9): a project of another cell holds none of this org's sites, so the refusal lands at siteId",
  },
  "GET /v1/access-grants query userId=": {
    status: 200,
    body: { items: [] },
    reason:
      "a filter over this org's grants: an id no grant of this org names lists nothing",
  },
  "GET /v1/invitations query projectId=": {
    status: 200,
    body: { items: [], nextCursor: null },
    reason:
      "a filter over this org's invitations: an id no invitation of this org names lists nothing",
  },
  "GET /v1/projects/{projectId}/members path {projectId}=": {
    status: 200,
    body: { items: [] },
    reason:
      "the project memberships of this org whose project_id is the id (P5-05): none, for any id this org has no project under",
  },
  "GET /v1/users/{userId}/sessions path {userId}=": {
    status: 200,
    body: { items: [] },
    reason:
      "the sessions of this org whose user_id is the id (P5-03): none, for any id that is no user of this org",
  },
  "POST /v1/users/{userId}/sessions/revoke path {userId}=": {
    status: 200,
    body: { revoked: [] },
    reason:
      "revokes this org's sessions of the id (P5-03): none, nothing written (the snapshot below)",
  },
  "POST /v1/projects/{projectId}/members body userId=": {
    status: 409,
    body: {
      status: 409,
      code: "request.conflict",
      key: "errors:request.conflict",
    },
    reason:
      "assigning a user who holds no membership of this org is request.conflict (P5-05), for any such id",
  },
};

const specialOf = (label: string) =>
  Object.entries(SPECIAL).find(([prefix]) => label.startsWith(prefix))?.[1];

/** A response body without its traceId (per request). */
function bodyOf(body: string): unknown {
  const parsed = JSON.parse(body) as unknown;
  if (isMap(parsed)) Reflect.deleteProperty(parsed, "traceId");
  return parsed;
}

/** Every probe of `own`'s API with `other`'s ids (condition 1). */
function probesOf(own: Fixture, other: Fixture): Probe[] {
  const otherIds = idsOf(other);
  const probes: Probe[] = [];
  for (const op of operationsOf(own.api)) {
    if (isScaffoldedRoute(op.path)) continue;
    if (!op.secured) continue;
    const template = templateBody(own, op.label);
    if (op.bodyFields.length > 0 && template === undefined) {
      throw new Error(`no template body for ${op.label}`);
    }
    const ownUrl = (replace?: { param: string; value: string }) =>
      op.path.replace(/\{(\w+)\}/g, (_m, name: string) =>
        replace !== undefined && replace.param === name
          ? replace.value
          : ownPathValue(own, op.path, name),
      );
    // Path parameters: each of the other cell's ids in turn.
    for (const param of op.pathParams) {
      for (const value of otherIds.all) {
        probes.push({
          label: `${op.label} path {${param}}=${value}`,
          value,
          method: op.method,
          url: ownUrl({ param, value }),
          ...(template === undefined ? {} : { body: template }),
        });
      }
    }
    const baseUrl = op.pathParams.length === 0 ? op.path : undefined;
    // Id-like query fields.
    for (const q of op.queryParams.filter((name) => ID_LIKE.test(name))) {
      const kinds = FIELD_KIND[q];
      if (kinds === undefined)
        throw new Error(`unclassified query ${op.label} ${q}`);
      if (baseUrl === undefined)
        throw new Error(`query id on a path route ${op.label}`);
      for (const kind of kinds) {
        for (const value of otherIds[kind]) {
          probes.push({
            label: `${op.label} query ${q}=${value}`,
            value,
            method: op.method,
            url: `${baseUrl}?${q}=${value}`,
            field: [q],
          });
        }
      }
    }
    // Id-like body fields.
    for (const field of op.bodyFields.filter((f) => ID_LIKE.test(leafOf(f)))) {
      if (`${op.label} ${field}` in OWN_ID_FIELDS) continue;
      if (leafOf(field) in NOT_RECORD_IDS) continue;
      const kinds = FIELD_KIND[leafOf(field)];
      if (kinds === undefined)
        throw new Error(`unclassified body ${op.label} ${field}`);
      if (template === undefined) throw new Error(`no template ${op.label}`);
      for (const kind of kinds) {
        for (const value of otherIds[kind]) {
          probes.push({
            label: `${op.label} body ${field}=${value}`,
            value,
            method: op.method,
            url: op.pathParams.length === 0 ? op.path : ownUrl(),
            body: withField(template, field, value),
            field: issuePathOf(field),
          });
        }
      }
    }
  }
  return probes;
}

/** Runs the probes as `own`'s owner; the status of each, by label. */
async function runProbes(
  own: Fixture,
  probes: readonly Probe[],
): Promise<Map<string, { status: number; body: string }>> {
  const out = new Map<string, { status: number; body: string }>();
  for (const p of probes) {
    const res = await call(own.api, own.owner.sub, p.method, p.url, {
      org: own.orgId,
      ...(p.body === undefined ? {} : { body: p.body }),
      ...(p.method === "POST" ? { idempotencyKey: key(own.tag) } : {}),
      ...(p.label.startsWith("POST /v1/devices")
        ? { headers: { "x-device-id": seedId() } }
        : {}),
    });
    out.set(p.label, { status: res.statusCode, body: res.body });
  }
  return out;
}

/** The probes whose answer is not a refusal of the probed id. */
function unrefused(
  probes: readonly Probe[],
  results: Map<string, { status: number; body: string }>,
): string[] {
  const bad: string[] = [];
  for (const p of probes) {
    const r = results.get(p.label);
    if (r === undefined) throw new Error(`no result ${p.label}`);
    const special = specialOf(p.label);
    if (special !== undefined) {
      const control = results.get(`${p.label} (control)`);
      const answer = JSON.stringify(bodyOf(r.body));
      const issues = (bodyOf(r.body) as { issues?: { path: unknown[] }[] })
        .issues;
      if (
        r.status === special.status &&
        (special.body === undefined ||
          answer === JSON.stringify(special.body)) &&
        (special.issuePath === undefined ||
          (Array.isArray(issues) &&
            issues.some(
              (i) =>
                JSON.stringify(i.path) === JSON.stringify(special.issuePath),
            ))) &&
        control?.status === r.status &&
        JSON.stringify(bodyOf(control.body)) === answer
      ) {
        continue;
      }
      bad.push(
        `${p.label} -> ${String(r.status)} ${r.body.slice(0, 200)} (control ${String(control?.status)})`,
      );
      continue;
    }
    if (r.status === 404) continue;
    if (r.status === 422) {
      const issues = (JSON.parse(r.body) as { issues?: { path: unknown[] }[] })
        .issues;
      const want = JSON.stringify(p.field ?? []);
      if (
        p.field !== undefined &&
        Array.isArray(issues) &&
        issues.some((i) => JSON.stringify(i.path) === want)
      ) {
        continue;
      }
    }
    bad.push(`${p.label} -> ${String(r.status)} ${r.body.slice(0, 200)}`);
  }
  return bad;
}

/**
 * Tables the owner's own requests change in their own cell while every
 * probe is refused: the reason for each.
 */
const SWEEP_OWN_CHANGES: Readonly<Record<string, string>> = {};

const sweeps = new Map<
  "a" | "b",
  { probes: Probe[]; statuses: Map<string, number> }
>();

async function sweep(own: Fixture, other: Fixture) {
  const probes = probesOf(own, other);
  const [ownBefore, otherBefore] = await Promise.all([
    snapshot(own.api),
    snapshot(other.api),
  ]);
  const controls = probes
    .filter((p) => specialOf(p.label) !== undefined)
    .map(controlOf);
  const reads = ownReadsOf(own);
  const results = await runProbes(own, [...probes, ...controls, ...reads]);
  const [ownAfter, otherAfter] = await Promise.all([
    snapshot(own.api),
    snapshot(other.api),
  ]);
  sweeps.set(own.tag, {
    probes: [...probes, ...reads],
    statuses: new Map([...results].map(([l, r]) => [l, r.status])),
  });
  const markers = markersOf(other);
  return {
    probes,
    reads: reads.map((p) => p.label),
    unreadable: reads
      .filter((p) => results.get(p.label)?.status !== 200)
      .map((p) => `${p.label} -> ${String(results.get(p.label)?.status)}`),
    // No answer, refusal or read, names anything of the other cell.
    leaking: [...results]
      .filter(([, r]) => markers.some((m) => r.body.includes(m)))
      .map(([label]) => label),
    unrefused: unrefused(probes, results),
    otherChanged: changed(otherBefore, otherAfter),
    ownChanged: changed(ownBefore, ownAfter),
  };
}

// ------------------------------------------------------------- the suite

beforeAll(async () => {
  two = await startTwoApis();
  A = await buildFixture(two.a, "a");
  B = await buildFixture(two.b, "b");
}, HOOK_MS);

afterAll(async () => {
  await two.stop();
}, HOOK_MS);

describe("two APIs, two cells, one directory", () => {
  test("each API is its own cell: its organisation exists only in its own database", async () => {
    for (const [own, other] of [
      [A, B],
      [B, A],
    ] as const) {
      expect(
        await own.api.admin("SELECT 1 FROM bricx.organizations WHERE id = $1", [
          own.orgId,
        ]),
      ).toHaveLength(1);
      expect(
        await own.api.admin("SELECT 1 FROM bricx.organizations WHERE id = $1", [
          other.orgId,
        ]),
      ).toHaveLength(0);
    }
    expect(
      await two.directory<{ org_id: string; cell_id: string }>(
        "SELECT org_id::text, cell_id FROM directory.org_directory WHERE org_id = ANY($1::uuid[]) ORDER BY cell_id",
        [[A.orgId, B.orgId]],
      ),
    ).toEqual([
      { org_id: A.orgId, cell_id: two.a.id },
      { org_id: B.orgId, cell_id: two.b.id },
    ]);
  });
});

describe("tables (derived from pg_catalog)", () => {
  test("each cell's tables are exactly the tenant, system-tenant, cell-level and infrastructure lists", async () => {
    const expected = [
      ...COVERED_TABLES(),
      ...Object.keys(INFRASTRUCTURE_TABLES),
    ].sort();
    for (const api of [two.a, two.b]) {
      expect(await catalogTables(api)).toEqual(expected);
    }
  });

  test("every tenant table holds a row of each cell's organisation; every cell-level table a row", async () => {
    const empty: string[] = [];
    for (const f of [A, B]) {
      for (const table of [
        ...Object.keys(TENANT_TABLES),
        ...Object.keys(SYSTEM_TENANT_TABLES),
      ]) {
        if (scaffolded.some((m) => m.table === table)) continue;
        const column = table === "bricx.organizations" ? "id" : "org_id";
        const rows = await f.api.admin(
          `SELECT 1 FROM ${quoted(table)} WHERE ${column} = $1 LIMIT 1`,
          [f.orgId],
        );
        if (rows.length === 0) empty.push(`${f.tag} ${table}`);
      }
      for (const table of CELL_LEVEL_TABLES) {
        const rows = await f.api.admin(
          `SELECT 1 FROM ${quoted(table)} LIMIT 1`,
          [],
        );
        if (rows.length === 0) empty.push(`${f.tag} ${table}`);
      }
    }
    expect(empty).toEqual([]);
  });
});

describe("route sweep (derived from the OpenAPI document)", () => {
  test("the public operations are exactly the pinned list; every other operation declares security", () => {
    for (const api of [two.a, two.b]) {
      const ops = operationsOf(api);
      expect(ops.filter((o) => !o.secured).map((o) => o.label)).toEqual(
        PUBLIC_OPERATIONS,
      );
      expect(
        ops.filter(
          (o) => !o.secured && !o.extensions.includes("x-bricx-public"),
        ),
      ).toEqual([]);
    }
  });

  test(
    "every guarded operation refuses a token of the other cell's issuer: 401",
    async () => {
      for (const [own, other] of [
        [A, B],
        [B, A],
      ] as const) {
        const bad: string[] = [];
        for (const op of operationsOf(own.api).filter((o) => o.secured)) {
          // The token is refused before any parameter is read.
          const url = op.path.replace(/\{\w+\}/g, own.projectId);
          const res = await call(own.api, other.owner.sub, op.method, url, {
            org: other.orgId,
            issuer: other.api.issuer,
            ...(templateBody(own, op.label) === undefined
              ? {}
              : { body: templateBody(own, op.label) }),
            ...(op.method === "POST" ? { idempotencyKey: key(own.tag) } : {}),
          });
          if (res.statusCode !== 401) {
            bad.push(`${op.label} -> ${String(res.statusCode)}`);
          }
        }
        expect(bad, `${own.tag} accepted ${other.tag}'s issuer`).toEqual([]);
      }
    },
    TEST_MS,
  );

  for (const [ownTag, otherTag] of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    test(
      `API ${ownTag} with cell ${otherTag}'s ids in every path parameter and id-like query and body field: 404 or 422 at that field; nothing written`,
      async () => {
        const own = ownTag === "a" ? A : B;
        const other = ownTag === "a" ? B : A;
        const result = await sweep(own, other);
        expect(result.probes.length).toBeGreaterThan(200);
        expect(result.reads.length).toBeGreaterThan(15);
        expect(result.unreadable).toEqual([]);
        expect(result.leaking).toEqual([]);
        expect(result.unrefused).toEqual([]);
        expect(result.otherChanged).toEqual([]);
        expect(result.ownChanged).toEqual(
          Object.keys(SWEEP_OWN_CHANGES).sort(),
        );
      },
      TEST_MS,
    );
  }
});

describe("E1: slug routing", () => {
  const resolve = (api: CellApi, query: string) =>
    api.app.inject({ method: "GET", url: `/v1/directory/resolve?${query}` });

  test("each slug resolves to its own cell through either API", async () => {
    for (const api of [two.a, two.b]) {
      for (const f of [A, B]) {
        const res = await resolve(api, `org_slug=${f.slug}`);
        expect(res.statusCode, res.body).toBe(200);
        expect(json(res)).toMatchObject({ cell: f.api.id });
        expect(res.body).not.toContain(f.orgId);
      }
    }
  });

  test("API B registering A's slug is refused by the directory; A's resolve is unchanged; cell B has no such org", async () => {
    const before = await resolve(two.a, `org_slug=${A.slug}`);
    const res = await call(
      two.b,
      "p608-b-squatter",
      "POST",
      "/v1/organizations",
      {
        idempotencyKey: key("b"),
        body: {
          slug: A.slug,
          legalName: "Squatter Ltd",
          country: "SL",
          defaultCurrency: "SLE",
          defaultLanguage: "en",
          timezone: "Africa/Freetown",
        },
      },
    );
    expect(res.statusCode, res.body).toBe(409);
    expect(json(res)).toMatchObject({ code: "organization.slug_unavailable" });
    for (const api of [two.a, two.b]) {
      const after = await resolve(api, `org_slug=${A.slug}`);
      expect(after.statusCode).toBe(200);
      expect(after.body).toBe(before.body);
    }
    expect(
      await two.b.admin("SELECT 1 FROM bricx.organizations WHERE slug = $1", [
        A.slug,
      ]),
    ).toEqual([]);
    expect(
      await two.directory<{ org_id: string }>(
        "SELECT org_id::text FROM directory.org_directory WHERE org_slug = $1",
        [A.slug],
      ),
    ).toEqual([{ org_id: A.orgId }]);
  });
});

describe("E2: an invitation token is refused by the other cell", () => {
  const outboxCount = async (api: CellApi) =>
    Number(
      (
        await one<{ n: string }>(
          api,
          "SELECT count(*)::text AS n FROM bricx.outbox",
          [],
        )
      ).n,
    );

  test("activate and accept of each cell's token on the other cell: 202 and 404, nothing written, an other_cell log line", async () => {
    for (const [own, other] of [
      [A, B],
      [B, A],
    ] as const) {
      const outbox = await outboxCount(other.api);
      const otherBefore = await snapshot(other.api);
      const logs = other.api.logs.length;
      const activate = await other.api.app.inject({
        method: "POST",
        url: "/v1/invitations/activate",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ token: own.pendingToken }),
      });
      expect(activate.statusCode, activate.body).toBe(202);
      expect(await outboxCount(other.api)).toBe(outbox);
      // The same person, signed in at the other cell (that cell's realm:
      // another subject, the same verified address), presents the token.
      const there = `p608-${other.tag}-guest-of-${own.tag}`;
      other.api.emails.set(there, own.pendingInvitee.email);
      const accept = await call(
        other.api,
        there,
        "POST",
        "/v1/invitations/accept",
        { body: { token: own.pendingToken } },
      );
      expect(accept.statusCode, accept.body).toBe(404);
      expect(json(accept)).toMatchObject({ code: "invitation.unavailable" });
      const lines = other.api.logs
        .slice(logs)
        .filter((l) => l.includes('"invitation.refused"'));
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(JSON.parse(line)).toMatchObject({ reason: "other_cell" });
        expect(line).not.toContain(own.pendingToken.split(".")[1]);
      }
      // Nothing of the token's org was written in the other cell; the
      // invitee's own sign-in there (users, sessions) is that cell's.
      const after = await snapshot(other.api);
      expect(
        changed(otherBefore, after).filter(
          (t) => !["bricx.users", "bricx.sessions"].includes(t),
        ),
      ).toEqual([]);
      expect(
        await other.api.admin("SELECT 1 FROM bricx.invitations WHERE id = $1", [
          own.pendingInvitationId,
        ]),
      ).toEqual([]);
    }
  });

  test("control: each token is accepted by its own cell", async () => {
    for (const own of [A, B]) {
      const res = await call(
        own.api,
        own.pendingInvitee.sub,
        "POST",
        "/v1/invitations/accept",
        { body: { token: own.pendingToken } },
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(
        await own.api.admin(
          "SELECT 1 FROM bricx.memberships WHERE org_id = $1 AND user_id = $2 AND removed_at IS NULL",
          [own.orgId, own.pendingInvitee.userId],
        ),
      ).toHaveLength(1);
    }
  });
});

/**
 * The worker's check, stood in for (decision D2(a)): only @bricx/db's
 * exported statements, as bricx_app in the claim's org, and the
 * directory_domain_writer handle. The DNS lookup is taken as present.
 */
async function standInCheck(f: Fixture): Promise<string> {
  return f.api.worker.withTx(
    { orgId: f.orgId, userId: f.owner.userId, projectIds: [] },
    async (tx) => {
      await lockClaimKey(tx, f.orgId, CONTEST);
      const claim = await readClaim(tx, f.domainId, true);
      if (claim?.status !== "pending") throw new Error("claim not pending");
      const answer = await two.domainWriter.claimDomain(claim.domain, f.orgId);
      if (answer === "held_elsewhere") {
        await endClaim(tx, f.domainId, {
          status: "failed",
          endReason: "held_elsewhere",
          releasePending: false,
          checked: true,
        });
      } else {
        await verifyClaim(tx, f.domainId, {
          scheduledChecks: claim.scheduledChecks,
          nextCheckAtMs: claim.nowMs + 7 * DAY,
        });
      }
      return answer;
    },
  );
}

describe("E3: the domain contest through the real routes", () => {
  test("both claims are pending; A verifies first, B's check then ends held_elsewhere; B's read names no org of A; resolve answers cell A through either API", async () => {
    for (const f of [A, B]) {
      const res = await call(
        f.api,
        f.owner.sub,
        "GET",
        `/v1/domains/${f.domainId}`,
        {
          org: f.orgId,
        },
      );
      expect(json(res)).toMatchObject({ domain: CONTEST, status: "pending" });
    }
    expect(await standInCheck(A)).toBe("claimed");
    expect(await standInCheck(B)).toBe("held_elsewhere");
    const readA = await call(
      A.api,
      A.owner.sub,
      "GET",
      `/v1/domains/${A.domainId}`,
      {
        org: A.orgId,
      },
    );
    expect(json(readA)).toMatchObject({ status: "verified", endReason: null });
    const readB = await call(
      B.api,
      B.owner.sub,
      "GET",
      `/v1/domains/${B.domainId}`,
      {
        org: B.orgId,
      },
    );
    expect(json(readB)).toMatchObject({
      status: "failed",
      endReason: "held_elsewhere",
      recordValue: null,
    });
    const listB = await call(B.api, B.owner.sub, "GET", "/v1/domains", {
      org: B.orgId,
    });
    for (const body of [readB.body, listB.body]) {
      for (const value of [A.orgId, A.slug, A.legalName, A.claimToken]) {
        expect(body).not.toContain(value);
      }
    }
    for (const api of [two.a, two.b]) {
      const res = await api.app.inject({
        method: "GET",
        url: `/v1/directory/resolve?email_domain=${CONTEST}`,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res)).toMatchObject({ cell: two.a.id });
      expect(res.body).not.toContain(A.orgId);
    }
    expect(
      await two.directory<{ org_id: string }>(
        "SELECT org_id::text FROM directory.org_email_domains WHERE domain = $1",
        [CONTEST],
      ),
    ).toEqual([{ org_id: A.orgId }]);
  });
});

/** The audit chain's genesis prev_hash: 32 zero bytes, in every org of every cell. */
const GENESIS = `\\x${"00".repeat(32)}`;

/**
 * Values both cells hold on purpose (condition 3): the contest domain,
 * the audit genesis hash, and the contest claim's idempotency request
 * hash (a hash of the same request, POST /v1/domains with that domain).
 */
async function sharedOnPurpose(): Promise<string[]> {
  const hashes = await Promise.all(
    [A, B].map(
      async (f) =>
        (
          await one<{ h: string }>(
            f.api,
            "SELECT '\\x' || encode(request_hash, 'hex') AS h FROM bricx.idempotency_keys WHERE key = $1 AND route = 'POST /v1/domains'",
            [f.claimKey],
          )
        ).h,
    ),
  );
  expect(hashes[0]).toBe(hashes[1]);
  return [CONTEST, GENESIS, hashes[0] ?? ""].sort();
}

/**
 * What a cell holds of the other's values, by design: E1's squatter typed
 * A's slug at cell B, and cell B keeps its own user's refused attempt
 * (bricx.org_create_attempts: the user, the key and request hashes, the
 * slug asked for, a fresh org id that never existed). No other value.
 */
const EXPECTED_IN = (own: Fixture, other: Fixture): Record<string, string[]> =>
  own.tag === "b" ? { "bricx.org_create_attempts": [needle(other.slug)] } : {};

describe("leak scan (to_jsonb of every row of every table)", () => {
  test("the values both cells hold are exactly the shared-on-purpose ones and E1's slug", async () => {
    const [a, b] = await Promise.all([
      identifyingValues(two.a),
      identifyingValues(two.b),
    ]);
    expect([...a].filter((v) => b.has(v)).sort()).toEqual(
      [...(await sharedOnPurpose()), A.slug].sort(),
    );
    // Cell B's attempt with A's slug is the squatter's, refused.
    const attempts = await two.b.admin<{
      user_id: string;
      org_id: string;
      state: string;
    }>(
      "SELECT user_id::text, org_id::text, state FROM bricx.org_create_attempts WHERE slug = $1",
      [A.slug],
    );
    expect(attempts).toHaveLength(1);
    const [attempt] = attempts;
    expect(attempt?.org_id).not.toBe(A.orgId);
    expect(attempt?.state).not.toBe("settled");
    expect(
      await two.b.admin("SELECT 1 FROM bricx.organizations WHERE id = $1", [
        attempt?.org_id,
      ]),
    ).toEqual([]);
  });

  for (const [ownTag, otherTag] of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    test(`no row in cell ${ownTag} holds a value only cell ${otherTag} has`, async () => {
      const own = ownTag === "a" ? A : B;
      const other = ownTag === "a" ? B : A;
      const shared = await sharedOnPurpose();
      // Values only the other cell has: not shared on purpose, and not
      // this cell's own slug (E1's squatter typed A's slug at cell B).
      const values = [...(await identifyingValues(other.api))].filter(
        (v) => !shared.includes(v) && v !== own.slug,
      );
      // The search set holds the other cell's ids, e-mails, slug,
      // subjects, token hashes and its claim token.
      for (const v of [
        other.orgId,
        other.owner.userId,
        other.batchEmail,
        other.slug,
        other.owner.sub,
        other.claimToken,
      ]) {
        expect(values).toContain(v);
      }
      expect(
        values.some((v) => v.startsWith("\\x")),
        "token hashes are searched",
      ).toBe(true);
      expect(await foundIn(own.api, values.map(needle))).toEqual(
        EXPECTED_IN(own, other),
      );
    });
  }

  test("the directory is a registry: its tables and columns are exactly the pinned ones; of each cell it holds only the org id, slug and verified domain", async () => {
    const columns = await two.directory<{ tbl: string; col: string }>(
      `SELECT table_schema || '.' || table_name AS tbl, column_name AS col
         FROM information_schema.columns WHERE table_schema = 'directory'
        ORDER BY 1, 2`,
    );
    const byTable: Record<string, string[]> = {};
    for (const { tbl, col } of columns) (byTable[tbl] ??= []).push(col);
    expect(byTable).toEqual(DIRECTORY_COLUMNS);
    const shared = await sharedOnPurpose();
    for (const f of [A, B]) {
      // Of each cell the directory holds the org id and slug (and the
      // verified contest domain); E1's slug at cell B is A's.
      const values = [...(await identifyingValues(f.api))].filter(
        (v) =>
          !shared.includes(v) &&
          ![A.orgId, A.slug, B.orgId, B.slug].includes(v),
      );
      const found: string[] = [];
      for (const table of Object.keys(DIRECTORY_COLUMNS)) {
        const rows = await two.directory<{ n: string }>(
          `SELECT n FROM unnest($1::text[]) AS n
            WHERE EXISTS (SELECT 1 FROM ${quoted(table)} t WHERE strpos(to_jsonb(t)::text, n) > 0)`,
          [values.map(needle)],
        );
        found.push(...rows.map((r) => `${table} ${r.n}`));
      }
      expect(found).toEqual([]);
    }
  });
});

describe("E4: API A never connects to cell B", () => {
  test(
    "with API B closed, cell B's Postgres has no session of any API role; with cell B's Postgres stopped, API A's sweep answers the same",
    async () => {
      const recorded = sweeps.get("a");
      if (recorded === undefined) throw new Error("the A sweep did not run");
      await two.b.app.close();
      await two.b.worker.close();
      // API A is busy meanwhile: its requests open nothing on cell B.
      await runProbes(A, recorded.probes.slice(0, 50));
      const sessions = await two.b.admin<{ usename: string; datname: string }>(
        `SELECT usename::text, datname::text FROM pg_stat_activity
          WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
            AND usename IN ('bricx_app', 'bricx_relay', 'bricx_owner', 'bricx_readonly',
                            'directory_reader', 'directory_writer', 'directory_domain_writer', 'directory_owner')`,
        [],
      );
      expect(sessions).toEqual([]);
      await two.cells.b.pg.container.stop();
      const again = await runProbes(A, recorded.probes);
      const differ = recorded.probes
        .filter(
          (p) => again.get(p.label)?.status !== recorded.statuses.get(p.label),
        )
        .map(
          (p) =>
            `${p.label}: ${String(recorded.statuses.get(p.label))} -> ${String(again.get(p.label)?.status)}`,
        );
      expect(differ).toEqual([]);
      const health = await two.a.app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(health.statusCode).toBe(200);
    },
    TEST_MS,
  );
});
