// P6-06d (ADR 0086; owner rulings D2, D5, condition C6; Done-when DW4,
// DW12, DW15), against a real Postgres 18 with the real bootstrap scripts
// and the real directory journal:
// - directory.blocked_domains equals @bricx/db FREE_MAIL_DOMAINS, row for
//   row (D2: one source of truth);
// - directory_domain_writer: a NOINHERIT login that may connect to
//   bricx_directory only, EXECUTE on directory.claim_domain() and
//   directory.release_domain() only; every SELECT, INSERT, UPDATE, DELETE
//   and TRUNCATE on every directory table is refused (42501, sabotage
//   S2), and it cannot connect to the cell database;
// - both functions are SECURITY DEFINER with a pinned search_path, owned
//   by directory_owner, no PUBLIC execute, no dynamic SQL;
// - claim_domain(): claimed, then already_yours for the same org,
//   held_elsewhere for another (the answer never carries an org id, S7);
//   a blocked domain is P6002 and never written (S1); an unknown org
//   23503; a malformed domain 23514; NULL 22023; first verifier holds
//   (D5) under 10 concurrent claims;
// - release_domain(): only the holder's row goes (S8); not_held otherwise;
//   idempotent;
// - openDirectoryDomainWriter(): the role check, the answers, the codes;
// - a resolve after a claim answers the holder's cell; after the release
//   404 (DW6, DW5's directory side);
// - nesting: a directory claim runs inside a cell withTx() (another
//   database: the worker holds the cell row FOR UPDATE while it claims,
//   DW14); a directory transaction inside another one, and a cell
//   withTx() or withRelayTx() inside a directory transaction, are still
//   refused.
import {
  type BootstrappedPostgres,
  appDatabase,
  directoryDatabase,
  exampleValue,
  rolePasswordKeys,
  startPostgres,
} from "@bricx/db-bootstrap/stack";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  DIRECTORY_DOMAIN_WRITER_ROLE,
  DirectoryDomainError,
  DirectoryRoleError,
  type DirectoryDomainWriter,
  openDirectoryDomainWriter,
  openDirectoryReader,
} from "../src/directory.js";
import {
  NestedTransactionError,
  openDatabase,
  openDirectoryDatabase,
  openRelayDatabase,
} from "../src/database.js";
import { FREE_MAIL_DOMAINS } from "../src/domains.js";
import { migrateDirectory } from "../src/migrate.js";

let pg18: BootstrappedPostgres;
let writer: DirectoryDomainWriter;

const ORG_A = "0192d4a0-0000-7000-8000-00000000dda1";
const ORG_B = "0192d4a0-0000-7000-8000-00000000ddb1";
const UNKNOWN = "0192d4a0-0000-7000-8000-00000000ddff";

const PASSWORDS: Record<string, string> = {
  directory_owner: "DIRECTORY_OWNER_PASSWORD",
  directory_reader: "DIRECTORY_READER_PASSWORD",
  directory_domain_writer: "DIRECTORY_DOMAIN_WRITER_PASSWORD",
};
const urlFor = (role: string, database = directoryDatabase) => ({
  reveal: () =>
    `postgres://${role}:${exampleValue(PASSWORDS[role] ?? "")}@${pg18.container.getHost()}:${String(pg18.container.getMappedPort(5432))}/${database}`,
});

async function asOwner<T extends pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const owner = await pg18.connectAs("directory_owner", directoryDatabase);
  try {
    return (await owner.query<T>(text, params)).rows;
  } finally {
    await owner.end();
  }
}

/** The SQLSTATE `text` ends with as directory_domain_writer ("ok" on success), rolled back. */
async function asWriter(text: string, params: unknown[] = []): Promise<string> {
  const client = await pg18.connectAs(
    "directory_domain_writer",
    directoryDatabase,
  );
  try {
    await client.query("BEGIN");
    try {
      await client.query(text, params);
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? "error";
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}

async function codeOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    if (error instanceof DirectoryDomainError) return error.code;
    return (error as { code?: unknown }).code ?? error;
  }
  return "ok";
}

const holderOf = async (domain: string) =>
  (
    await asOwner<{ org_id: string }>(
      "SELECT org_id::text FROM directory.org_email_domains WHERE domain = $1",
      [domain],
    )
  )[0]?.org_id;

beforeAll(async () => {
  pg18 = await startPostgres();
  await migrateDirectory(urlFor("directory_owner"));
  await asOwner(`INSERT INTO directory.cells (id, api_base_url, keycloak_url) VALUES
    ('af-south-1', 'https://api.af-south-1.bricx.invalid', 'https://id.af-south-1.bricx.invalid/realms/bricx'),
    ('eu-west-1', 'https://api.eu-west-1.bricx.invalid', 'https://id.eu-west-1.bricx.invalid/realms/bricx')`);
  await asOwner(
    `INSERT INTO directory.org_directory (org_id, org_slug, cell_id) VALUES
      ($1, 'alpha', 'af-south-1'), ($2, 'beta', 'eu-west-1')`,
    [ORG_A, ORG_B],
  );
  writer = openDirectoryDomainWriter(urlFor("directory_domain_writer"));
});
afterAll(async () => {
  await writer.close();
  await pg18.container.stop();
});

describe("directory.blocked_domains (D2)", () => {
  test("equals FREE_MAIL_DOMAINS, row for row", async () => {
    const rows = await asOwner<{ domain: string }>(
      'SELECT domain FROM directory.blocked_domains ORDER BY domain COLLATE "C"',
    );
    expect(rows.map((r) => r.domain)).toEqual(
      [...FREE_MAIL_DOMAINS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  test("has ENABLE + FORCE RLS and no grant to anyone but its owner", async () => {
    const admin = await pg18.admin(directoryDatabase);
    try {
      const { rows } = await admin.query<{
        rls: boolean;
        force: boolean;
        acl: string | null;
        owner: string;
      }>(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS force,
                relacl::text AS acl, pg_get_userbyid(relowner) AS owner
         FROM pg_class WHERE oid = 'directory.blocked_domains'::regclass`,
      );
      expect(rows[0]).toEqual({
        rls: true,
        force: true,
        acl: null,
        owner: "directory_owner",
      });
    } finally {
      await admin.end();
    }
  });
});

describe("directory_domain_writer (C6, DW4)", () => {
  test("a NOINHERIT login, no superuser, BYPASSRLS, CREATEDB or CREATEROLE; search_path pinned", async () => {
    const admin = await pg18.admin();
    try {
      const { rows } = await admin.query<Record<string, unknown>>(
        `SELECT rolcanlogin, rolsuper, rolinherit, rolbypassrls, rolcreatedb,
                rolcreaterole, rolreplication, rolconfig::text AS config
         FROM pg_roles WHERE rolname = 'directory_domain_writer'`,
      );
      expect(rows[0]).toEqual({
        rolcanlogin: true,
        rolsuper: false,
        rolinherit: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        config: '{"search_path=directory, pg_temp"}',
      });
    } finally {
      await admin.end();
    }
  });

  test("EXECUTE on the two functions only; no table privilege anywhere in the directory", async () => {
    const admin = await pg18.admin(directoryDatabase);
    try {
      const tables = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants
         WHERE grantee = 'directory_domain_writer'`,
      );
      expect(tables.rows[0]?.n).toBe(0);
      const functions = await admin.query<{ f: string }>(
        `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f FROM pg_proc p
         WHERE p.pronamespace = 'directory'::regnamespace
           AND has_function_privilege('directory_domain_writer', p.oid, 'EXECUTE')
         ORDER BY 1`,
      );
      expect(functions.rows.map((r) => r.f)).toEqual([
        "claim_domain(p_domain text, p_org uuid)",
        "release_domain(p_domain text, p_org uuid)",
      ]);
    } finally {
      await admin.end();
    }
  });

  test("every read or write of a directory table is refused (S2)", async () => {
    for (const statement of [
      "SELECT * FROM directory.org_email_domains",
      "SELECT * FROM directory.org_directory",
      "SELECT * FROM directory.cells",
      "SELECT * FROM directory.blocked_domains",
      `INSERT INTO directory.org_email_domains (domain, org_id, verified_at) VALUES ('x.example', '${ORG_A}', now())`,
      "UPDATE directory.org_email_domains SET org_id = org_id",
      "DELETE FROM directory.org_email_domains",
      "DELETE FROM directory.blocked_domains",
      "TRUNCATE directory.org_email_domains",
      "INSERT INTO directory.blocked_domains (domain) VALUES ('x.example')",
      "SELECT * FROM directory_migrations.applied",
    ]) {
      expect([statement, await asWriter(statement)]).toEqual([
        statement,
        "42501",
      ]);
    }
  });

  test("cannot connect to the cell database", async () => {
    await expect(
      pg18.connectAs("directory_domain_writer", appDatabase),
    ).rejects.toMatchObject({ code: "42501" });
  });

  test("the functions: definers owned by directory_owner, pinned search_path, no PUBLIC execute, no dynamic SQL", async () => {
    const admin = await pg18.admin(directoryDatabase);
    try {
      const { rows } = await admin.query<{
        f: string;
        definer: boolean;
        owner: string;
        config: string;
        public: boolean;
        def: string;
      }>(
        `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f, p.prosecdef AS definer,
                pg_get_userbyid(p.proowner) AS owner, p.proconfig::text AS config,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public,
                pg_get_functiondef(p.oid) AS def
         FROM pg_proc p WHERE p.pronamespace = 'directory'::regnamespace AND p.prosecdef ORDER BY 1`,
      );
      expect(
        rows.map((r) => [r.f, r.definer, r.owner, r.config, r.public]),
      ).toEqual([
        [
          "claim_domain(p_domain text, p_org uuid)",
          true,
          "directory_owner",
          '{"search_path=pg_catalog, pg_temp"}',
          false,
        ],
        [
          "release_domain(p_domain text, p_org uuid)",
          true,
          "directory_owner",
          '{"search_path=pg_catalog, pg_temp"}',
          false,
        ],
      ]);
      for (const row of rows) {
        expect(/\bEXECUTE\b/i.test(row.def)).toBe(false);
      }
    } finally {
      await admin.end();
    }
  });
});

describe("claim_domain() and release_domain() (D5, DW4)", () => {
  test("claimed, then already_yours for the holder, held_elsewhere for another org; never an org id (S7)", async () => {
    expect(await writer.claimDomain("alpha.example", ORG_A)).toBe("claimed");
    expect(await writer.claimDomain("alpha.example", ORG_A)).toBe(
      "already_yours",
    );
    expect(await writer.claimDomain("alpha.example", ORG_B)).toBe(
      "held_elsewhere",
    );
    expect(await holderOf("alpha.example")).toBe(ORG_A);
    const raw = await asOwner<{ outcome: string }>(
      "SELECT directory.claim_domain('alpha.example', $1) AS outcome",
      [ORG_B],
    );
    expect(raw).toEqual([{ outcome: "held_elsewhere" }]);
    expect(JSON.stringify(raw)).not.toContain(ORG_A);
  });

  test("a blocked domain is P6002 and never written (S1); unknown org 23503; malformed 23514; NULL 22023", async () => {
    expect(await codeOf(() => writer.claimDomain("gmail.com", ORG_A))).toBe(
      "blocked",
    );
    expect(await holderOf("gmail.com")).toBeUndefined();
    expect(
      await asWriter("SELECT directory.claim_domain('outlook.com', $1)", [
        ORG_A,
      ]),
    ).toBe("P6002");
    expect(
      await codeOf(() => writer.claimDomain("nobody.example", UNKNOWN)),
    ).toBe("unknown_org");
    expect(
      await asWriter("SELECT directory.claim_domain('Bad_Domain', $1)", [
        ORG_A,
      ]),
    ).toBe("23514");
    expect(
      await asWriter("SELECT directory.claim_domain(NULL, $1)", [ORG_A]),
    ).toBe("22023");
    expect(
      await asWriter("SELECT directory.release_domain('x.example', NULL)"),
    ).toBe("22023");
  });

  test("the handle refuses malformed input before any query", async () => {
    for (const [domain, org] of [
      ["Upper.Example", ORG_A],
      ["x.example", "nope"],
      ["", ORG_A],
      ["x.example", ORG_A.toUpperCase()],
    ] as const) {
      expect(await codeOf(() => writer.claimDomain(domain, org))).toBe(
        "invalid_input",
      );
      expect(await codeOf(() => writer.releaseDomain(domain, org))).toBe(
        "invalid_input",
      );
    }
    expect(new DirectoryDomainError("blocked").message).not.toContain(".");
  });

  test("release: only the holder's row goes (S8); not_held otherwise; idempotent", async () => {
    expect(await writer.claimDomain("beta.example", ORG_B)).toBe("claimed");
    expect(await writer.releaseDomain("beta.example", ORG_A)).toBe("not_held");
    expect(await holderOf("beta.example")).toBe(ORG_B);
    expect(await writer.releaseDomain("beta.example", ORG_B)).toBe("released");
    expect(await holderOf("beta.example")).toBeUndefined();
    expect(await writer.releaseDomain("beta.example", ORG_B)).toBe("not_held");
    expect(await writer.claimDomain("beta.example", ORG_A)).toBe("claimed");
    expect(await holderOf("beta.example")).toBe(ORG_A);
  });

  test("first verifier holds under 10 concurrent claims from two orgs", async () => {
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        writer.claimDomain("race.example", i % 2 === 0 ? ORG_A : ORG_B),
      ),
    );
    expect(answers.filter((a) => a === "claimed")).toHaveLength(1);
    const holder = await holderOf("race.example");
    for (const [i, answer] of answers.entries()) {
      const org = i % 2 === 0 ? ORG_A : ORG_B;
      if (answer === "claimed") continue;
      expect(answer).toBe(org === holder ? "already_yours" : "held_elsewhere");
    }
  });

  test("resolve: the holder's cell after a claim, nothing after the release", async () => {
    const reader = openDirectoryReader(urlFor("directory_reader"));
    try {
      expect(await writer.claimDomain("resolve.example", ORG_B)).toBe(
        "claimed",
      );
      expect(
        await reader.resolve({ emailDomain: "resolve.example" }),
      ).toMatchObject({
        cell: "eu-west-1",
      });
      expect(await writer.releaseDomain("resolve.example", ORG_B)).toBe(
        "released",
      );
      expect(
        await reader.resolve({ emailDomain: "resolve.example" }),
      ).toBeUndefined();
    } finally {
      await reader.close();
    }
  });

  test("the handle checks its role: another login is refused", async () => {
    const wrong = openDirectoryDomainWriter(urlFor("directory_reader"));
    try {
      await expect(
        wrong.claimDomain("role.example", ORG_A),
      ).rejects.toBeInstanceOf(DirectoryRoleError);
    } finally {
      await wrong.close();
    }
    expect(DIRECTORY_DOMAIN_WRITER_ROLE).toBe("directory_domain_writer");
    await writer.ping();
  });
});

describe("nesting (DW14)", () => {
  test("a directory claim runs inside a cell withTx(); a directory transaction inside another, and a cell withTx() or withRelayTx() inside a directory transaction, are refused", async () => {
    const cell = openDatabase({
      reveal: () =>
        `postgres://bricx_app:${exampleValue(rolePasswordKeys.bricx_app)}@${pg18.container.getHost()}:${String(pg18.container.getMappedPort(5432))}/${appDatabase}`,
    });
    const relay = openRelayDatabase({
      reveal: () =>
        `postgres://bricx_relay:${exampleValue(rolePasswordKeys.bricx_relay)}@${pg18.container.getHost()}:${String(pg18.container.getMappedPort(5432))}/${appDatabase}`,
    });
    const directory = openDirectoryDatabase(urlFor("directory_owner"), {
      role: "directory_owner",
      readOnly: true,
      onWrongRole: () => new DirectoryRoleError(),
    });
    try {
      const ctx = { orgId: ORG_A, userId: ORG_A, projectIds: [] };
      expect(
        await cell.withTx(ctx, () =>
          writer.claimDomain("nested.example", ORG_A),
        ),
      ).toBe("claimed");
      expect(await holderOf("nested.example")).toBe(ORG_A);
      await expect(
        directory.transaction(() =>
          directory.transaction(() => Promise.resolve(1)),
        ),
      ).rejects.toBeInstanceOf(NestedTransactionError);
      await expect(
        directory.transaction(() =>
          writer.claimDomain("nested2.example", ORG_A),
        ),
      ).rejects.toBeInstanceOf(NestedTransactionError);
      expect(await holderOf("nested2.example")).toBeUndefined();
      // The other direction stays refused: no cell transaction (and no
      // pooled cell connection) is ever held open by a directory one.
      let inner = false;
      await expect(
        directory.transaction(() =>
          cell.withTx(ctx, () => {
            inner = true;
            return Promise.resolve(1);
          }),
        ),
      ).rejects.toBeInstanceOf(NestedTransactionError);
      expect(inner).toBe(false);
      // Nor a relay transaction (withRelayTx()).
      let relayInner = false;
      await expect(
        directory.transaction(() =>
          relay.withRelayTx(() => {
            relayInner = true;
            return Promise.resolve(1);
          }),
        ),
      ).rejects.toBeInstanceOf(NestedTransactionError);
      expect(relayInner).toBe(false);
    } finally {
      await cell.close();
      await relay.close();
      await directory.close();
    }
  });
});
