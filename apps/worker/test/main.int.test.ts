// P4-06 (Done when 7): the built worker, as `pnpm --filter @bricx/worker
// start` runs it (node --import register.js main.js, no env file).
// - A bad environment exits 1 naming keys only, before Valkey or Postgres.
// - It refuses to start unless Valkey's maxmemory-policy is noeviction
//   (condition 4): an evicting Valkey could drop jobs the outbox already
//   marked published.
// - A good one publishes pending rows, and SIGTERM stops it gracefully:
//   the batch in flight finishes, then exit 0 with worker.stopped logged.
// - P5-02 commit 1 (P4 point 23): a value in an outbox payload or in a
//   connection URL never reaches the worker's output. A row carrying a
//   sentinel is dead-lettered (outbox.dead_letter logged at error, the
//   relay's debug lines on); an unreachable database whose password is
//   the sentinel logs worker.boot_failed with its code only.
// - P6-06c wiring fix: boot gives the memberships consumer its ownership
//   expirer and reader and the invitations consumer its bulk processor and
//   stale-batch reader, so ownership.expire and invitations.bulk jobs run
//   (here: rows naming no transfer and no batch settle as missing) instead
//   of failing with "not configured".
// - P6-06d (ADR 0086, architect condition of 2026-11-16): with
//   DNS_RESOLVERS and DIRECTORY_DOMAIN_DATABASE_URL set, boot starts the
//   domains consumer, its sweep (the due reader) and the release job: a
//   domains.check and a domains.release row naming no claim settle as
//   missing, the sweep runs, and nothing is "not configured".
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import path from "node:path";
import {
  directoryDatabase,
  rolePasswordKeys,
  waitFor,
} from "@bricx/db-bootstrap/stack";
import { migrateDirectory } from "@bricx/db/migrate";
import { type Database, openDatabase } from "@bricx/db/database";
import { insertOutbox } from "@bricx/db/outbox";
import { createUuidV7Generator } from "@bricx/ids/uuid-v7";
import { type Keycloak, startKeycloak } from "@bricx/keycloak-realm/testing";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { openValkey } from "../src/relay/valkey.js";
import { exampleValue, workerEnv } from "./env.js";
import { type Stack, startStack } from "./stack.js";

const appDir = path.resolve(import.meta.dirname, "..");
const outDir = path.join(appDir, "dist");
const ORG = "0199e1a0-0000-7000-8000-00000000000a";
const USER = "0199e1a0-0000-7000-8000-000000000001";
const ids = createUuidV7Generator({ clock: { now: () => Date.now() } });

const HOOK_MS = 600_000;
let stack: Stack;
let keycloak: Keycloak;
let app: Database;

beforeAll(async () => {
  // The real build (`pnpm --filter @bricx/worker build`).
  execFileSync(
    process.execPath,
    [
      path.resolve(appDir, "../../node_modules/typescript/bin/tsc"),
      "-p",
      path.join(appDir, "tsconfig.build.json"),
    ],
    { cwd: appDir, stdio: "pipe" },
  );
  [stack, keycloak] = await Promise.all([startStack(), startKeycloak()]);
  app = openDatabase({ reveal: () => stack.url("bricx_app") });
}, HOOK_MS);
afterAll(async () => {
  await app.close();
  await Promise.all([stack.stop(), keycloak.container.stop()]);
}, HOOK_MS);

const env = (overrides: Record<string, string> = {}) =>
  workerEnv({
    DATABASE_URL: stack.url("bricx_app"),
    RELAY_DATABASE_URL: stack.url("bricx_relay"),
    VALKEY_URL: stack.valkeyUrl(),
    KEYCLOAK_ISSUER: `${keycloak.base}/realms/bricx`,
    LOG_LEVEL: "info",
    ...overrides,
  });

interface Run {
  child: ChildProcess;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function run(environment: Record<string, string>): Run {
  const child = spawn(
    process.execPath,
    [
      "--import",
      path.join(outDir, "register.js"),
      path.join(outDir, "main.js"),
    ],
    {
      cwd: appDir,
      env: { PATH: process.env.PATH ?? "", ...environment },
      stdio: "pipe",
    },
  );
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  child.stderr.on("data", (d: Buffer) => (out += d.toString("utf8")));
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.on("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, output: () => out, exited };
}

async function setPolicy(policy: string): Promise<void> {
  const client = openValkey({ reveal: () => stack.valkeyUrl() });
  try {
    await client.connect();
    await client.config("SET", "maxmemory-policy", policy);
  } finally {
    client.disconnect();
  }
}

describe("the built worker", () => {
  test("a missing and an invalid key exit 1 naming keys only", async () => {
    const good = env();
    const bad = Object.fromEntries(
      Object.entries({ ...good, LOG_LEVEL: "loud" }).filter(
        ([key]) => key !== "RELAY_DATABASE_URL",
      ),
    );
    const r = run(bad);
    expect(await r.exited).toEqual({ code: 1, signal: null });
    const out = r.output();
    expect(out).toContain("worker config is invalid");
    expect(out).toContain("RELAY_DATABASE_URL: missing");
    expect(out).toContain("LOG_LEVEL: invalid_value");
    for (const secret of [
      exampleValue("BRICX_APP_PASSWORD"),
      exampleValue("VALKEY_PASSWORD"),
      exampleValue("KEYCLOAK_WORKER_CLIENT_SECRET"),
      "loud",
    ]) {
      expect(out).not.toContain(secret);
    }
  });

  test("refuses to start unless Valkey's maxmemory-policy is noeviction (condition 4)", async () => {
    await setPolicy("allkeys-lru");
    try {
      const r = run(env());
      expect(await r.exited).toEqual({ code: 1, signal: null });
      const out = r.output();
      expect(out).toContain('"msg":"worker.boot_failed"');
      expect(out).toContain('"code":"valkey_eviction_policy"');
      expect(out).not.toContain("worker.started");
      expect(out).not.toContain(exampleValue("VALKEY_PASSWORD"));
    } finally {
      await setPolicy("noeviction");
    }
  });

  test("an unreachable relay database: exit 1, code only", async () => {
    const r = run(
      env({
        RELAY_DATABASE_URL: stack.url("bricx_relay").replace(/:\d+\//, ":1/"),
      }),
    );
    expect(await r.exited).toEqual({ code: 1, signal: null });
    expect(r.output()).toContain('"code":"database_unavailable"');
    expect(r.output()).not.toContain(exampleValue("BRICX_RELAY_PASSWORD"));
  });

  test("an unreachable app database (DATABASE_URL, the expiry consumer's bricx_app pool, P5-06): exit 1, app_database_unavailable only", async () => {
    const r = run(
      env({
        DATABASE_URL: stack.url("bricx_app").replace(/:\d+\//, ":1/"),
      }),
    );
    expect(await r.exited).toEqual({ code: 1, signal: null });
    expect(r.output()).toContain('"code":"app_database_unavailable"');
    expect(r.output()).not.toContain(exampleValue("BRICX_APP_PASSWORD"));
  });

  test("an unreachable Keycloak, or a rejected service-account secret: exit 1, keycloak_unavailable only (P5-04, owner condition 3)", async () => {
    const wrong = "wrong-secret-sentinel-4e9a-personal";
    for (const overrides of [
      { KEYCLOAK_ISSUER: "http://127.0.0.1:1/realms/bricx" },
      { KEYCLOAK_WORKER_CLIENT_SECRET: wrong },
    ]) {
      const r = run(env(overrides));
      expect(await r.exited).toEqual({ code: 1, signal: null });
      const out = r.output();
      expect(out).toContain('"msg":"worker.boot_failed"');
      expect(out).toContain('"code":"keycloak_unavailable"');
      expect(out).not.toContain("worker.started");
      expect(out).not.toContain(wrong);
      expect(out).not.toContain(exampleValue("KEYCLOAK_WORKER_CLIENT_SECRET"));
    }
  });

  test("publishes pending rows, then SIGTERM stops it gracefully: exit 0, worker.stopped", async () => {
    const id = ids.next();
    await app.withTx({ orgId: ORG, userId: USER, projectIds: [] }, (tx) =>
      insertOutbox(tx, "system.ping", {}, id),
    );
    const inspect = new Queue("system", {
      connection: openValkey({ reveal: () => stack.valkeyUrl() }),
    });
    try {
      const r = run(env());
      await waitFor(
        "worker.started",
        () =>
          Promise.resolve(
            r.output().includes("worker.started") ? true : undefined,
          ),
        30_000,
      );
      await waitFor(
        "the job",
        async () =>
          (await inspect.getJob(id)) === undefined ? undefined : true,
        30_000,
      );
      r.child.kill("SIGTERM");
      expect(await r.exited).toEqual({ code: 0, signal: null });
      const out = r.output();
      expect(out).toContain('"revocationTtlSeconds":330');
      // P5-06: the expiry consumer's sweep is scheduled at boot.
      expect(out).toContain('"accessSweepEveryMs":300000');
      expect(out).toContain('"msg":"worker.stopped"');
      expect(out.indexOf("worker.started")).toBeLessThan(
        out.indexOf("worker.stopped"),
      );
      for (const secret of [
        exampleValue("BRICX_RELAY_PASSWORD"),
        exampleValue("VALKEY_PASSWORD"),
        exampleValue("KEYCLOAK_WORKER_CLIENT_SECRET"),
      ]) {
        expect(out).not.toContain(secret);
      }
    } finally {
      await inspect.close();
    }
  });
});

describe("P6-06c wiring: the built worker runs ownership.expire and invitations.bulk", () => {
  test("a job naming no transfer logs ownership.missing; one naming no batch logs invitation_batch.processed (missing); neither is 'not configured'", async () => {
    const transferId = ids.next();
    const batchId = ids.next();
    await app.withTx(
      { orgId: ORG, userId: USER, projectIds: [] },
      async (tx) => {
        await insertOutbox(
          tx,
          "ownership.expire",
          {
            transferId,
            toUserId: USER,
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
          },
          ids.next(),
        );
        await insertOutbox(
          tx,
          "invitations.bulk",
          { batchId, createdBy: USER },
          ids.next(),
        );
      },
    );
    const r = run(env());
    try {
      await waitFor(
        "both jobs settled",
        () =>
          Promise.resolve(
            r.output().includes(transferId) &&
              r.output().includes(batchId) &&
              r.output().includes('"msg":"ownership.missing"') &&
              r.output().includes('"msg":"invitation_batch.processed"')
              ? true
              : undefined,
          ),
        60_000,
      );
    } finally {
      r.child.kill("SIGTERM");
      await r.exited;
    }
    const out = r.output();
    expect(out).toContain('"state":"missing"');
    expect(out).not.toContain("not configured");
  });
});

describe("P6-06d wiring: the built worker runs the domains consumer, its sweep and the release job", () => {
  test("a domains.check and a domains.release naming no claim settle as missing; the sweep runs; nothing is 'not configured'", async () => {
    const host = stack.postgres.container.getHost();
    const port = String(stack.postgres.container.getMappedPort(5432));
    const directoryUrl = (
      role: "directory_owner" | "directory_domain_writer",
    ) =>
      `postgres://${role}:${exampleValue(rolePasswordKeys[role])}@${host}:${port}/${directoryDatabase}`;
    await migrateDirectory({ reveal: () => directoryUrl("directory_owner") });
    const checkId = ids.next();
    const releaseId = ids.next();
    await app.withTx(
      { orgId: ORG, userId: USER, projectIds: [] },
      async (tx) => {
        await insertOutbox(
          tx,
          "domains.check",
          { domainId: checkId, createdBy: USER },
          ids.next(),
        );
        await insertOutbox(
          tx,
          "domains.release",
          { domainId: releaseId, createdBy: USER },
          ids.next(),
        );
      },
    );
    const r = run(
      env({
        LOG_LEVEL: "debug",
        DNS_RESOLVERS: "127.0.0.1:5399,127.0.0.2:5399",
        DIRECTORY_DOMAIN_DATABASE_URL: directoryUrl("directory_domain_writer"),
      }),
    );
    try {
      await waitFor(
        "both jobs settled and the sweep ran",
        () =>
          Promise.resolve(
            r.output().includes(checkId) &&
              r.output().includes(releaseId) &&
              r.output().includes('"msg":"domain.checked"') &&
              r.output().includes('"msg":"domain.release"') &&
              r.output().includes('"msg":"domain.sweep"')
              ? true
              : undefined,
          ),
        90_000,
      );
    } finally {
      r.child.kill("SIGTERM");
      await r.exited;
    }
    const lines = r
      .output()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(
      lines.find((l) => l.msg === "domain.checked" && l.domainId === checkId),
    ).toMatchObject({ outcome: "missing", source: "manual" });
    expect(
      lines.find((l) => l.msg === "domain.release" && l.domainId === releaseId),
    ).toMatchObject({ outcome: "missing" });
    expect(r.output()).not.toContain("not configured");
    expect(r.output()).not.toContain("directory_domain_unavailable");
  });
});

const SENTINEL = "sentinel-9a6f13b4-personal-value";

describe("P5-02 commit 1: no payload or URL value in the worker's output (P4 point 23)", () => {
  test("a dead-lettered row whose payload holds the sentinel: outbox.dead_letter logged, the sentinel nowhere", async () => {
    const id = ids.next();
    const admin = await stack.postgres.admin();
    try {
      await admin.query(
        "INSERT INTO bricx.outbox (id, org_id, topic, payload) VALUES ($1, $2, 'system.unknown', $3)",
        [id, ORG, JSON.stringify({ v: SENTINEL })],
      );
    } finally {
      await admin.end();
    }
    const r = run(env({ LOG_LEVEL: "debug", OUTBOX_DEAD_LETTER_AFTER: "1" }));
    await waitFor(
      "outbox.dead_letter",
      () =>
        Promise.resolve(
          r.output().includes("outbox.dead_letter") ? true : undefined,
        ),
      30_000,
    );
    r.child.kill("SIGTERM");
    expect(await r.exited).toEqual({ code: 0, signal: null });
    const out = r.output();
    expect(out).toContain(`"outboxId":"${id}"`);
    expect(out).toContain('"lastError":"unknown_topic"');
    expect(out).toContain('"level":20');
    expect(out).not.toContain(SENTINEL);
  });

  test("an unreachable database whose password is the sentinel: worker.boot_failed, code only", async () => {
    const r = run(
      env({
        RELAY_DATABASE_URL: `postgres://bricx_relay:${SENTINEL}@127.0.0.1:1/bricx`,
      }),
    );
    expect(await r.exited).toEqual({ code: 1, signal: null });
    expect(r.output()).toContain('"code":"database_unavailable"');
    expect(r.output()).not.toContain(SENTINEL);
  });
});
