// Two API instances on two cells and one directory (P6-08, the P6 exit's
// "two orgs in two cells fully isolated"; owner approval 2026-11-30, D1).
// - startTwoCells() (tooling/db-bootstrap/src/cells.ts, from P6-06d DW5)
//   gives two Postgres 18 containers; cell af-south-1's bricx_directory
//   is THE directory.
// - Each cell is migrated; the directory gets its journal and the dev
//   cells rows.
// - Each API is its own createApp(): its CELL_ID, its own cell database
//   only, its own Valkey, its own TestIssuer (realm keys), its own log
//   capture and userinfo double. Both read the one directory as
//   directory_reader and reserve slugs as directory_writer.
// Config is injected (loadApiConfig(apiEnv(...))); nothing here sets
// process.env (owner condition 8).
import { Writable } from "node:stream";
import { loadApiConfig } from "@bricx/config/api";
import {
  CELL_A,
  CELL_B,
  type TestCell,
  type TwoCells,
  startTwoCells,
} from "@bricx/db-bootstrap/cells";
import {
  type BootstrappedPostgres,
  type StartedValkey,
  startValkey,
} from "@bricx/db-bootstrap/stack";
import { type Database, openDatabase } from "@bricx/db/database";
import { ensureDevCells } from "@bricx/db/dev-cells";
import {
  type DirectoryDomainWriter,
  openDirectoryDomainWriter,
} from "@bricx/db/directory";
import { migrate, migrateDirectory } from "@bricx/db/migrate";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createApp } from "../../src/app.js";
import type { UserinfoAnswer } from "../../src/modules/invitations/userinfo.js";
import { apiEnv } from "../env.js";
import { fakeProbes } from "../probes.js";
import { TestIssuer, bearer, fixedRevocations } from "./auth.js";
import { memoryRateLimits } from "./rate-limit.js";

export type Res = Awaited<ReturnType<NestFastifyApplication["inject"]>>;

export interface CellApi {
  readonly id: typeof CELL_A | typeof CELL_B;
  readonly cell: TestCell;
  readonly app: NestFastifyApplication;
  readonly issuer: TestIssuer;
  readonly valkey: StartedValkey;
  /** Every log line the API wrote. */
  readonly logs: string[];
  /** The verified e-mail the userinfo double answers for a subject. */
  readonly emails: Map<string, string>;
  /** bricx_app on this cell: the worker's role, for its statements. */
  readonly worker: Database;
  /** Rows as the test superuser on this cell's database. */
  admin<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<R[]>;
}

export interface TwoApis {
  readonly cells: TwoCells;
  readonly a: CellApi;
  readonly b: CellApi;
  /** directory_domain_writer on the one directory (the worker's credential). */
  readonly domainWriter: DirectoryDomainWriter;
  /** Rows as directory_owner on the one directory. */
  directory<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<R[]>;
  stop(): Promise<void>;
}

const LIMITS = "ip=100000,user=100000,org=100000,window=600";

/** The sub claim of a token this suite signed (the userinfo double). */
function subjectOf(token: string): string {
  const payload: unknown = JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
  );
  const sub: unknown =
    typeof payload === "object" && payload !== null
      ? Reflect.get(payload, "sub")
      : undefined;
  if (typeof sub !== "string") throw new Error("userinfo: no sub");
  return sub;
}

type PgClient = Awaited<ReturnType<BootstrappedPostgres["admin"]>>;

async function rowsOf<R extends Record<string, unknown>>(
  connect: () => Promise<PgClient>,
  text: string,
  params: unknown[],
): Promise<R[]> {
  const client = await connect();
  try {
    return (await client.query<R>(text, params)).rows;
  } finally {
    await client.end();
  }
}

async function startApi(cells: TwoCells, cell: TestCell): Promise<CellApi> {
  const [issuer, valkey] = await Promise.all([
    TestIssuer.start(),
    startValkey(),
  ]);
  await migrate({ reveal: () => cell.url("bricx_owner") });
  const logs: string[] = [];
  const emails = new Map<string, string>();
  const app = await createApp(
    loadApiConfig(
      apiEnv({
        ...issuer.env(),
        CELL_ID: cell.id,
        DATABASE_URL: cell.url("bricx_app"),
        VALKEY_URL: valkey.url(),
        DIRECTORY_DATABASE_URL: cells.directoryUrl("directory_reader"),
        DIRECTORY_WRITER_DATABASE_URL: cells.directoryUrl("directory_writer"),
        RATE_LIMIT_DEFAULT: LIMITS,
        RATE_LIMIT_AUTH_ADJACENT: LIMITS,
        RATE_LIMIT_INVITATION: LIMITS,
      }),
    ),
    {
      probes: fakeProbes(),
      revocationStore: fixedRevocations(),
      rateLimitStore: memoryRateLimits(),
      userinfo: {
        read: (token: string): Promise<UserinfoAnswer> => {
          const sub = subjectOf(token);
          const email = emails.get(sub);
          if (email === undefined) throw new Error("userinfo: no e-mail");
          return Promise.resolve({ sub, email, emailVerified: true });
        },
      },
      logStream: new Writable({
        write(chunk: Buffer, _encoding, done) {
          logs.push(...chunk.toString("utf8").split("\n").filter(Boolean));
          done();
        },
      }),
    },
  );
  await app.init();
  return {
    id: cell.id,
    cell,
    app,
    issuer,
    valkey,
    logs,
    emails,
    worker: openDatabase({ reveal: () => cell.url("bricx_app") }),
    admin: (text, params = []) => rowsOf(() => cell.pg.admin(), text, params),
  };
}

export async function startTwoApis(): Promise<TwoApis> {
  const cells = await startTwoCells();
  const owner = { reveal: () => cells.directoryUrl("directory_owner") };
  await migrateDirectory(owner);
  await ensureDevCells(owner);
  const [a, b] = await Promise.all([
    startApi(cells, cells.a),
    startApi(cells, cells.b),
  ]);
  const domainWriter = openDirectoryDomainWriter({
    reveal: () => cells.directoryUrl("directory_domain_writer"),
  });
  const close = async (api: CellApi) => {
    await api.app.close().catch(() => undefined);
    await api.worker.close().catch(() => undefined);
    await api.issuer.close();
    await api.valkey.stop();
  };
  return {
    cells,
    a,
    b,
    domainWriter,
    directory: (text, params = []) =>
      rowsOf(
        () => cells.a.pg.connectAs("directory_owner", "bricx_directory"),
        text,
        params,
      ),
    async stop() {
      await domainWriter.close().catch(() => undefined);
      await Promise.all([close(a), close(b)]);
      await cells.stop().catch(() => undefined);
    },
  };
}

export interface CallOptions {
  /** The org_id claim; undefined drops it. */
  readonly org?: string;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  /** Sign with this issuer instead of the API's own (cross-cell tokens). */
  readonly issuer?: TestIssuer;
  /** Extra request headers (e.g. x-device-id). */
  readonly headers?: Readonly<Record<string, string>>;
}

/** One request to `api` as `sub`: the issuer's sid for the subject, acr mfa, auth_time now. */
export async function call(
  api: CellApi,
  sub: string,
  method: string,
  url: string,
  options: CallOptions = {},
): Promise<Res> {
  const issuer = options.issuer ?? api.issuer;
  const now = Math.floor(Date.now() / 1000);
  const token = await issuer.token({
    sub,
    ...(options.org === undefined ? {} : { org_id: options.org }),
    acr: "mfa",
    auth_time: now,
  });
  const headers: Record<string, string> = {
    ...bearer(token),
    ...options.headers,
  };
  if (options.idempotencyKey !== undefined) {
    headers["idempotency-key"] = options.idempotencyKey;
  }
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return api.app.inject({
    method: method as "GET",
    url,
    headers,
    ...(options.body === undefined
      ? {}
      : { payload: JSON.stringify(options.body) }),
  });
}
