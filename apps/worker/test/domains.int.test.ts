// The domain checks, re-checks and releases (P6-06d, ADR 0086; owner
// rulings D3-D5, D8, conditions 1-3; Done-when DW3, DW5-DW9, DW13-DW15),
// against two real cells and one real directory (the shared two-cell
// harness, @bricx/db-bootstrap/cells) and a UDP test DNS server on
// 127.0.0.1 and 127.0.0.2 (dns-server.ts):
// - DW3: the value on both resolvers verifies (the directory row, the
//   audit, the next re-check in 7 days); on one only, another org's
//   token, a different case, NXDOMAIN or no data leave it pending
//   (nothing counted for a pending claim); chunks are joined; SERVFAIL
//   and a timeout are transient.
// - DW5: org A (af-south-1) verifies; org B (eu-west-1) on the same
//   directory gets failed/held_elsewhere, never A's id; resolve answers
//   A's cell. DW15: B's pending claim never blocked A.
// - DW6, DW13: a verified domain is re-checked on schedule; a definitive
//   failure counts only at a scheduled check; 3 failures within 14 days
//   do not release, 3 spanning 14 days do; a transient answer or a manual
//   check never counts; a success clears the count. A release removes
//   the directory row (resolve 404), only the org's own.
// - DW7: a pending claim past expires_at (database clock) fails as
//   expired at the sweep with no DNS query; its release is queued.
// - DW14: a claim removed while its lookup ran ends with nothing held in
//   the directory; a crash between the directory and the cell leaves it
//   pending and the retry verifies it (already_yours); a stale check of
//   an ended claim queues a release (condition 2).
// - Condition 3: a release is skipped while an open claim of the org
//   holds the domain; remove-then-reclaim under concurrency always ends
//   with the verified claim's directory row in place.
// - DW7 at the claim step (decision 1): the database clock is read with
//   clock_timestamp() after the (org, domain) lock and the FOR UPDATE
//   re-read; a claim whose expires_at passes while its lookup runs, or
//   while it waits for the lock, ends expired and claim_domain() never
//   runs. One still ahead verifies.
// - DW14, the directory failing inside the cell transaction: unavailable
//   or past its statement timeout, the check rejects and the claim stays
//   pending with nothing counted, audited, queued or held; the next check
//   verifies it.
// - DW9: no token or domain in a log line; no token in an audit row.
import { randomBytes } from "node:crypto";
import {
  CELL_A,
  CELL_B,
  type TestCell,
  type TwoCells,
  startTwoCells,
} from "@bricx/db-bootstrap/cells";
import { seedOrganization } from "@bricx/db-bootstrap/fixtures";
import { DOMAIN_SCHEDULE } from "@bricx/config/domains";
import {
  type Database,
  type RelayDatabase,
  openDatabase,
  openRelayDatabase,
} from "@bricx/db/database";
import {
  type DirectoryDomainWriter,
  type DirectoryReader,
  openDirectoryDomainWriter,
  openDirectoryReader,
} from "@bricx/db/directory";
import { ensureDevCells } from "@bricx/db/dev-cells";
import { recordName, recordValue } from "@bricx/db/domains";
import { migrate, migrateDirectory } from "@bricx/db/migrate";
import { createUuidV7Generator } from "@bricx/ids/uuid-v7";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type DomainChecker,
  createDomainChecker,
} from "../src/domains/check.js";
import {
  DOMAINS_SWEEP,
  type DomainDeps,
  processDomainJob,
} from "../src/domains/consumer.js";
import { type TxtLookup, createTxtLookup } from "../src/domains/resolver.js";
import { dueDomainReader } from "../src/memberships/due.js";
import type { RelayLogger } from "../src/relay/relay.js";
import {
  type DnsAnswer,
  type TestDnsServer,
  startDnsPair,
} from "./dns-server.js";

const HOOK_MS = 600_000;
const DAY = 86_400_000;
const ids = createUuidV7Generator({ clock: { now: () => Date.now() } });

interface Logged {
  msg: string;
  fields: Record<string, unknown>;
}
function recorder(): RelayLogger & { lines: Logged[] } {
  const lines: Logged[] = [];
  const at = () => (fields: Record<string, unknown>, msg: string) => {
    lines.push({ msg, fields });
  };
  return { lines, debug: at(), info: at(), warn: at(), error: at() };
}

interface CellRig {
  cell: TestCell;
  app: Database;
  relay: RelayDatabase;
  checker: DomainChecker;
  deps: DomainDeps;
}

let cells: TwoCells;
let dns: [TestDnsServer, TestDnsServer];
let lookup: TxtLookup;
let writer: DirectoryDomainWriter;
let reader: DirectoryReader;
let a: CellRig;
let b: CellRig;
const logger = recorder();

const newToken = () => randomBytes(32).toString("base64url");
let slugs = 0;

async function onCell<T extends Record<string, unknown>>(
  rig: CellRig,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const admin = await rig.cell.pg.admin();
  try {
    return (await admin.query<T>(text, params)).rows;
  } finally {
    await admin.end();
  }
}

async function inDirectory<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const owner = await cells.a.pg.connectAs(
    "directory_owner",
    "bricx_directory",
  );
  try {
    return (await owner.query<T>(text, params)).rows;
  } finally {
    await owner.end();
  }
}

interface Org {
  rig: CellRig;
  id: string;
  user: string;
}

/** An organisation in `rig`'s cell, registered in the directory, with one user. */
async function newOrg(rig: CellRig): Promise<Org> {
  const id = ids.next();
  const user = ids.next();
  slugs += 1;
  await seedOrganization((text, params) => onCell(rig, text, params), id);
  await onCell(
    rig,
    `INSERT INTO bricx.users (id, keycloak_sub, created_at, last_seen_at)
     VALUES ($1, $2, now() - interval '30 days', now() - interval '30 days')`,
    [user, `dom-${user}`],
  );
  await inDirectory(
    "INSERT INTO directory.org_directory (org_id, org_slug, cell_id) VALUES ($1, $2, $3)",
    [id, `dom-org-${String(slugs)}`, rig.cell.id],
  );
  return { rig, id, user };
}

interface Claim {
  org: Org;
  id: string;
  domain: string;
  token: string;
}

/** A pending claim, due now unless `nextMs` says otherwise (offsets from the database clock). */
async function newClaim(
  org: Org,
  domain: string,
  o: { createdMs?: number; expiresMs?: number; nextMs?: number } = {},
): Promise<Claim> {
  const id = ids.next();
  const token = newToken();
  await onCell(
    org.rig,
    `INSERT INTO bricx.org_domains (id, org_id, domain, token, created_by,
       created_at, updated_at, expires_at, next_check_at)
     VALUES ($1, $2, $3, $4, $5,
       now() + make_interval(secs => $6::double precision / 1000),
       now() + make_interval(secs => $6::double precision / 1000),
       now() + make_interval(secs => $7::double precision / 1000),
       now() + make_interval(secs => $8::double precision / 1000))`,
    [
      id,
      org.id,
      domain,
      token,
      org.user,
      o.createdMs ?? -DAY,
      o.expiresMs ?? 6 * DAY,
      o.nextMs ?? -1000,
    ],
  );
  return { org, id, domain, token };
}

const ref = (c: Claim) => ({
  id: c.id,
  orgId: c.org.id,
  createdBy: c.org.user,
});
const check = (c: Claim, scheduled = true) =>
  c.org.rig.checker.check(ref(c), scheduled, `test.${c.id}`);
const release = (c: Claim) => c.org.rig.checker.release(ref(c), `test.${c.id}`);

interface Row {
  status: string;
  end_reason: string | null;
  release_pending: boolean;
  scheduled_checks: number;
  failed_checks: number;
  first_failed: boolean;
  next_in_ms: number | null;
}
const rowOf = async (c: Claim): Promise<Row | undefined> =>
  (
    await onCell<Row & Record<string, unknown>>(
      c.org.rig,
      `SELECT status, end_reason, release_pending, scheduled_checks, failed_checks,
              first_failed_at IS NOT NULL AS first_failed,
              (extract(epoch from next_check_at - now()) * 1000)::float8 AS next_in_ms
       FROM bricx.org_domains WHERE id = $1`,
      [c.id],
    )
  )[0];
/** Makes the claim due now (its next scheduled check reached). */
const makeDue = (c: Claim) =>
  onCell(
    c.org.rig,
    "UPDATE bricx.org_domains SET next_check_at = now() - interval '1 second' WHERE id = $1",
    [c.id],
  );
const holderOf = async (domain: string) =>
  (
    await inDirectory<{ org_id: string }>(
      "SELECT org_id::text FROM directory.org_email_domains WHERE domain = $1",
      [domain],
    )
  )[0]?.org_id;
const auditOf = (c: Claim) =>
  onCell<{
    action: string;
    actor_id: string | null;
    after: Record<string, unknown>;
  }>(
    c.org.rig,
    "SELECT action, actor_id::text, after FROM bricx.audit_events WHERE entity_id = $1 ORDER BY seq",
    [c.id],
  );
const releasesOf = (c: Claim) =>
  onCell<{ n: number }>(
    c.org.rig,
    "SELECT count(*)::int AS n FROM bricx.outbox WHERE topic = 'domains.release' AND payload->>'domainId' = $1",
    [c.id],
  ).then((r) => r[0]?.n ?? 0);

/** Both resolvers answer `answer` (or each its own). */
function publish(
  c: Claim,
  first: DnsAnswer | undefined,
  second: DnsAnswer | undefined = first,
) {
  dns[0].set(recordName(c.domain), first);
  dns[1].set(recordName(c.domain), second);
}
const value = (c: Claim) => ({ records: [[recordValue(c.token)]] });

let domainSeq = 0;
const nextDomain = (label: string) => {
  domainSeq += 1;
  return `${label}-${String(domainSeq)}.example.org`;
};

async function rig(cell: TestCell): Promise<CellRig> {
  await migrate({ reveal: () => cell.url("bricx_owner") });
  const app = openDatabase({ reveal: () => cell.url("bricx_app") });
  const relay = openRelayDatabase({ reveal: () => cell.url("bricx_relay") });
  const checker = createDomainChecker({
    database: app,
    directory: writer,
    lookup,
    schedule: DOMAIN_SCHEDULE,
    clock: { now: () => Date.now() },
  });
  return {
    cell,
    app,
    relay,
    checker,
    deps: { checker, due: dueDomainReader(relay), logger },
  };
}

beforeAll(async () => {
  [cells, dns] = await Promise.all([startTwoCells(), startDnsPair()]);
  const owner = { reveal: () => cells.directoryUrl("directory_owner") };
  await migrateDirectory(owner);
  await ensureDevCells(owner);
  writer = openDirectoryDomainWriter({
    reveal: () => cells.directoryUrl("directory_domain_writer"),
  });
  reader = openDirectoryReader({
    reveal: () => cells.directoryUrl("directory_reader"),
  });
  lookup = createTxtLookup(
    dns.map((s) => ({ address: s.address, port: s.port })),
  );
  [a, b] = await Promise.all([rig(cells.a), rig(cells.b)]);
}, HOOK_MS);
afterAll(async () => {
  for (const r of [a, b]) {
    await r.app.close().catch(() => undefined);
    await r.relay.close().catch(() => undefined);
  }
  await writer.close().catch(() => undefined);
  await reader.close().catch(() => undefined);
  await Promise.all(dns.map((s) => s.close()));
  await cells.stop();
}, HOOK_MS);

describe("verification through both resolvers (DW3, D3)", () => {
  test("the value on both: verified, the directory row, audited as system, re-checked in 7 days; resolve answers the cell", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("both"));
    publish(c, value(c));
    expect(await check(c)).toEqual({ outcome: "verified", answer: "present" });
    const row = await rowOf(c);
    expect(row).toMatchObject({
      status: "verified",
      scheduled_checks: 1,
      failed_checks: 0,
    });
    expect(Math.abs((row?.next_in_ms ?? 0) - 7 * DAY)).toBeLessThan(60_000);
    expect(await holderOf(c.domain)).toBe(org.id);
    expect(
      (await auditOf(c)).map((e) => [e.action, e.actor_id, e.after]),
    ).toEqual([
      ["org.domain.verified", null, { status: "verified", domain: c.domain }],
    ]);
    expect(await reader.resolve({ emailDomain: c.domain })).toMatchObject({
      cell: CELL_A,
    });
  });

  test("on one resolver only (S3), another org's token or a different case (condition 8): pending, nothing in the directory", async () => {
    const org = await newOrg(a);
    const other = await newClaim(org, nextDomain("other"));
    const c = await newClaim(org, nextDomain("one"));
    for (const [first, second] of [
      [value(c), "nxdomain"],
      ["nxdomain", value(c)],
      [value(c), { records: [["v=spf1 -all"]] }],
      [value(other), value(other)],
      [
        { records: [[recordValue(c.token).toUpperCase()]] },
        { records: [[recordValue(c.token).toLowerCase()]] },
      ],
      [
        { records: [[`${recordValue(c.token)} `]] },
        { records: [[`${recordValue(c.token)} `]] },
      ],
    ] as const) {
      await makeDue(c);
      publish(c, first, second);
      expect((await check(c)).outcome).toBe("pending");
    }
    expect(await rowOf(c)).toMatchObject({
      status: "pending",
      failed_checks: 0,
      scheduled_checks: 6,
    });
    expect(await holderOf(c.domain)).toBeUndefined();
    expect(await auditOf(c)).toEqual([]);
  });

  test("chunks are joined; NXDOMAIN and no data are absent; SERVFAIL and a timeout transient", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("chunks"));
    const answers: [DnsAnswer, DnsAnswer, string][] = [
      ["nxdomain", "nxdomain", "absent"],
      ["nodata", "nxdomain", "absent"],
      ["servfail", "servfail", "transient"],
      ["servfail", "nxdomain", "transient"],
      ["silent", "nxdomain", "transient"],
    ];
    for (const [first, second, expected] of answers) {
      await makeDue(c);
      publish(c, first, second);
      const result = await check(c);
      expect([first, second, result.outcome, result.answer]).toEqual([
        first,
        second,
        "pending",
        expected,
      ]);
    }
    const v = recordValue(c.token);
    await makeDue(c);
    publish(
      c,
      { records: [[v.slice(0, 9), v.slice(9, 40), v.slice(40)]] },
      { records: [["x"], [v]] },
    );
    expect((await check(c)).outcome).toBe("verified");
  }, 60_000);

  test("the pending schedule: the next slot after each scheduled check, never past the expiry", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("slots"), {
      createdMs: -1000,
      expiresMs: 7 * DAY,
    });
    publish(c, "nxdomain");
    await check(c);
    const row = await rowOf(c);
    // Created a second ago: the second slot is 5 minutes after creation.
    expect(row?.scheduled_checks).toBe(1);
    expect(Math.abs((row?.next_in_ms ?? 0) - 5 * 60_000)).toBeLessThan(5_000);
    // Not due again yet: a scheduled run is skipped with no DNS question.
    const before = dns[0].queries(recordName(c.domain));
    expect((await check(c)).outcome).toBe("skipped");
    expect(dns[0].queries(recordName(c.domain))).toBe(before);
  });
});

describe("two cells, one directory (DW5, DW15, D5)", () => {
  test("B's pending claim never blocks A; A verifies; B is failed/held_elsewhere, never told A's id; resolve answers A's cell", async () => {
    const orgA = await newOrg(a);
    const orgB = await newOrg(b);
    const domain = nextDomain("contest");
    const claimB = await newClaim(orgB, domain);
    const claimA = await newClaim(orgA, domain);
    dns[0].set(recordName(domain), {
      records: [[recordValue(claimA.token)], [recordValue(claimB.token)]],
    });
    dns[1].set(recordName(domain), {
      records: [[recordValue(claimA.token)], [recordValue(claimB.token)]],
    });
    expect((await check(claimA)).outcome).toBe("verified");
    expect(await holderOf(domain)).toBe(orgA.id);
    expect((await check(claimB)).outcome).toBe("held_elsewhere");
    expect(await rowOf(claimB)).toMatchObject({
      status: "failed",
      end_reason: "held_elsewhere",
      release_pending: false,
    });
    const audit = await auditOf(claimB);
    expect(audit.map((e) => [e.action, e.after])).toEqual([
      [
        "org.domain.failed",
        { status: "failed", domain, reason: "held_elsewhere" },
      ],
    ]);
    expect(JSON.stringify(audit)).not.toContain(orgA.id);
    expect(await holderOf(domain)).toBe(orgA.id);
    expect(await reader.resolve({ emailDomain: domain })).toMatchObject({
      cell: CELL_A,
    });
    // B's cell holds nothing of A.
    const leaked = await onCell<{ n: number }>(
      b,
      "SELECT count(*)::int AS n FROM bricx.org_domains WHERE org_id = $1",
      [orgA.id],
    );
    expect(leaked[0]?.n).toBe(0);
    expect(CELL_B).toBe(b.cell.id);
  });
});

describe("re-verification and release (DW6, DW13, D4)", () => {
  async function verified(label: string): Promise<Claim> {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain(label));
    publish(c, value(c));
    expect((await check(c)).outcome).toBe("verified");
    return c;
  }

  test("3 definitive failures within 14 days do not release; spanning 14 days they do; the release frees the directory", async () => {
    const c = await verified("recheck");
    publish(c, "nxdomain");
    for (let i = 1; i <= 3; i += 1) {
      await makeDue(c);
      expect((await check(c)).outcome).toBe("failed");
      expect(await rowOf(c)).toMatchObject({
        status: "verified",
        failed_checks: i,
        first_failed: true,
      });
    }
    await onCell(
      c.org.rig,
      "UPDATE bricx.org_domains SET first_failed_at = now() - interval '14 days' WHERE id = $1",
      [c.id],
    );
    await makeDue(c);
    expect((await check(c)).outcome).toBe("released");
    expect(await rowOf(c)).toMatchObject({
      status: "released",
      end_reason: "reverification_failed",
      release_pending: true,
    });
    expect(await releasesOf(c)).toBe(1);
    expect(await holderOf(c.domain)).toBe(c.org.id);
    expect(await release(c)).toBe("released");
    expect(await holderOf(c.domain)).toBeUndefined();
    expect(await reader.resolve({ emailDomain: c.domain })).toBeUndefined();
    expect((await rowOf(c))?.release_pending).toBe(false);
    expect((await auditOf(c)).map((e) => e.action)).toEqual([
      "org.domain.verified",
      "org.domain.released",
      "org.domain.directory_released",
    ]);
    expect(await release(c)).toBe("none");
  });

  test("a transient answer never counts (S9); a manual check never counts (DW13); a success clears the count", async () => {
    const c = await verified("transient");
    await onCell(
      c.org.rig,
      "UPDATE bricx.org_domains SET failed_checks = 2, first_failed_at = now() - interval '20 days' WHERE id = $1",
      [c.id],
    );
    publish(c, "servfail", "nxdomain");
    await makeDue(c);
    expect((await check(c)).outcome).toBe("rechecked");
    const row = await rowOf(c);
    expect(row).toMatchObject({ status: "verified", failed_checks: 2 });
    expect(
      Math.abs((row?.next_in_ms ?? 0) - DOMAIN_SCHEDULE.transientRetryMs),
    ).toBeLessThan(60_000);
    publish(c, "nxdomain");
    for (let i = 0; i < 3; i += 1) {
      expect((await check(c, false)).outcome).toBe("rechecked");
    }
    expect(await rowOf(c)).toMatchObject({
      status: "verified",
      failed_checks: 2,
    });
    publish(c, value(c));
    await makeDue(c);
    expect((await check(c)).outcome).toBe("rechecked");
    expect(await rowOf(c)).toMatchObject({
      status: "verified",
      failed_checks: 0,
      first_failed: false,
    });
  });

  test("a manual check verifies a pending claim when the record is there", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("manual"), { nextMs: DAY });
    publish(c, value(c));
    expect((await check(c, false)).outcome).toBe("verified");
    expect((await rowOf(c))?.scheduled_checks).toBe(0);
  });

  test("an org's release never removes another org's row (S8)", async () => {
    const c = await verified("owner-only");
    const intruder = await newOrg(b);
    const fake = await newClaim(intruder, c.domain);
    await onCell(
      b,
      "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', ended_at = now(), next_check_at = NULL, release_pending = true WHERE id = $1",
      [fake.id],
    );
    expect(await release(fake)).toBe("not_held");
    expect(await holderOf(c.domain)).toBe(c.org.id);
  });
});

describe("expiry (DW7, DW8)", () => {
  test("the sweep fails a pending claim past expires_at as expired, with no DNS question; its release is queued", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("expired"), {
      createdMs: -8 * DAY,
      expiresMs: -1000,
      nextMs: -1000,
    });
    publish(c, value(c));
    const before = dns[0].queries() + dns[1].queries();
    await processDomainJob(
      { name: DOMAINS_SWEEP, data: {}, attemptsMade: 0, opts: {} },
      a.deps,
    );
    expect(await rowOf(c)).toMatchObject({
      status: "failed",
      end_reason: "expired",
      release_pending: true,
    });
    expect(
      dns[0].queries(recordName(c.domain)) +
        dns[1].queries(recordName(c.domain)),
    ).toBe(0);
    expect(dns[0].queries() + dns[1].queries()).toBeGreaterThanOrEqual(before);
    expect(
      (await auditOf(c)).map((e) => [e.action, e.actor_id, e.after]),
    ).toEqual([
      [
        "org.domain.failed",
        null,
        { status: "failed", domain: c.domain, reason: "expired" },
      ],
    ]);
    expect(await releasesOf(c)).toBe(1);
    // The next sweep settles the owed release.
    await processDomainJob(
      { name: DOMAINS_SWEEP, data: {}, attemptsMade: 0, opts: {} },
      a.deps,
    );
    expect((await rowOf(c))?.release_pending).toBe(false);
  });
});

describe("races (DW14, conditions 2 and 3)", () => {
  test("removed while its lookup ran: nothing is held in the directory", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("inflight"));
    const removing: TxtLookup = {
      async lookup(domain, token) {
        await onCell(
          a,
          "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', ended_at = now(), next_check_at = NULL, release_pending = true WHERE id = $1",
          [c.id],
        );
        return lookup.lookup(domain, token);
      },
    };
    publish(c, value(c));
    const checker = createDomainChecker({
      database: a.app,
      directory: writer,
      lookup: removing,
      schedule: DOMAIN_SCHEDULE,
      clock: { now: () => Date.now() },
    });
    expect((await checker.check(ref(c), true, "race")).outcome).toBe("skipped");
    expect(await holderOf(c.domain)).toBeUndefined();
    expect((await rowOf(c))?.status).toBe("removed");
    expect(await release(c)).toBe("not_held");
    expect((await rowOf(c))?.release_pending).toBe(false);
  });

  test("a verified domain removed while its re-check ran is released from the directory", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("inflight-v"));
    publish(c, value(c));
    expect((await check(c)).outcome).toBe("verified");
    await makeDue(c);
    const removing: TxtLookup = {
      async lookup(domain, token) {
        await onCell(
          a,
          "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', ended_at = now(), next_check_at = NULL, release_pending = true WHERE id = $1",
          [c.id],
        );
        return lookup.lookup(domain, token);
      },
    };
    const checker = createDomainChecker({
      database: a.app,
      directory: writer,
      lookup: removing,
      schedule: DOMAIN_SCHEDULE,
      clock: { now: () => Date.now() },
    });
    await checker.check(ref(c), true, "race");
    expect(await holderOf(c.domain)).toBe(org.id);
    expect(await release(c)).toBe("released");
    expect(await holderOf(c.domain)).toBeUndefined();
  });

  test("a crash between the directory and the cell leaves the claim pending; the retry verifies it (already_yours)", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("crash"));
    publish(c, value(c));
    const crashing = {
      async claimDomain(domain: string, orgId: string) {
        await writer.claimDomain(domain, orgId);
        throw new Error("crash after the directory commit");
      },
      releaseDomain: (domain: string, orgId: string) =>
        writer.releaseDomain(domain, orgId),
    };
    const checker = createDomainChecker({
      database: a.app,
      directory: crashing,
      lookup,
      schedule: DOMAIN_SCHEDULE,
      clock: { now: () => Date.now() },
    });
    await expect(checker.check(ref(c), true, "crash")).rejects.toThrow("crash");
    expect(await rowOf(c)).toMatchObject({
      status: "pending",
      scheduled_checks: 0,
    });
    expect(await holderOf(c.domain)).toBe(org.id);
    expect((await check(c)).outcome).toBe("verified");
    expect(await auditOf(c)).toHaveLength(1);
  });

  test("a stale check of an ended claim with no release owed queues one (condition 2)", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("stale"));
    await onCell(
      a,
      "UPDATE bricx.org_domains SET status = 'failed', end_reason = 'held_elsewhere', ended_at = now(), next_check_at = NULL WHERE id = $1",
      [c.id],
    );
    expect((await check(c, false)).outcome).toBe("release_queued");
    expect(await rowOf(c)).toMatchObject({ release_pending: true });
    expect(await releasesOf(c)).toBe(1);
  });

  test("a release is skipped while an open claim of the org holds the domain (condition 3)", async () => {
    const org = await newOrg(a);
    const domain = nextDomain("reclaim");
    const first = await newClaim(org, domain);
    publish(first, value(first));
    expect((await check(first)).outcome).toBe("verified");
    await onCell(
      a,
      "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', ended_at = now(), next_check_at = NULL, release_pending = true WHERE id = $1",
      [first.id],
    );
    const second = await newClaim(org, domain);
    expect(await release(first)).toBe("skipped_open");
    expect(await holderOf(domain)).toBe(org.id);
    expect((await rowOf(first))?.release_pending).toBe(false);
    publish(second, value(second));
    expect((await check(second)).outcome).toBe("verified");
    expect(await holderOf(domain)).toBe(org.id);
  });

  test("remove-then-reclaim under concurrency: a verified claim always keeps its directory row", async () => {
    for (let round = 0; round < 5; round += 1) {
      const org = await newOrg(a);
      const domain = nextDomain("race");
      const first = await newClaim(org, domain);
      publish(first, value(first));
      expect((await check(first)).outcome).toBe("verified");
      await onCell(
        a,
        "UPDATE bricx.org_domains SET status = 'removed', end_reason = 'removed_by_admin', ended_at = now(), next_check_at = NULL, release_pending = true WHERE id = $1",
        [first.id],
      );
      const second = await newClaim(org, domain);
      publish(second, value(second));
      const [released, checked] = await Promise.all([
        release(first),
        check(second),
      ]);
      expect(["skipped_open", "released"]).toContain(released);
      expect(checked.outcome).toBe("verified");
      expect([round, await holderOf(domain)]).toEqual([round, org.id]);
    }
  });
});

describe("the claim step at the database clock (DW7, DW14)", () => {
  /** A lookup that answers present only after the database clock passes `untilMs` (epoch ms). */
  const lookupUntil = (rigOf: CellRig, untilMs: () => number): TxtLookup => ({
    async lookup() {
      for (;;) {
        const now = Number(
          (
            await onCell<{ ms: string }>(
              rigOf,
              "SELECT (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text AS ms",
            )
          )[0]?.ms,
        );
        if (now >= untilMs()) return "present";
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  });

  test("expires_at reached while the lookup ran: the locked re-read (database clock) ends it expired; claim_domain() never runs", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("boundary-late"), {
      expiresMs: 1_500,
    });
    const expires = Number(
      (
        await onCell<{ ms: string }>(
          a,
          "SELECT (floor(extract(epoch from expires_at) * 1000))::bigint::text AS ms FROM bricx.org_domains WHERE id = $1",
          [c.id],
        )
      )[0]?.ms,
    );
    let claims = 0;
    const checker = createDomainChecker({
      database: a.app,
      directory: {
        claimDomain: (d, o) => {
          claims += 1;
          return writer.claimDomain(d, o);
        },
        releaseDomain: (d, o) => writer.releaseDomain(d, o),
      },
      lookup: lookupUntil(a, () => expires),
      schedule: DOMAIN_SCHEDULE,
      clock: { now: () => Date.now() },
    });
    expect(await checker.check(ref(c), true, "late")).toEqual({
      outcome: "expired",
      answer: "present",
    });
    expect(claims).toBe(0);
    expect(await holderOf(c.domain)).toBeUndefined();
    expect(await rowOf(c)).toMatchObject({
      status: "failed",
      end_reason: "expired",
      release_pending: true,
    });
  });

  test("the advisory-lock wait crosses expires_at: the clock read after the lock ends it expired; claim_domain() never runs (decision 1)", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("lock-wait"), {
      expiresMs: 1_500,
    });
    const expires = Number(
      (
        await onCell<{ ms: string }>(
          a,
          "SELECT (floor(extract(epoch from expires_at) * 1000))::bigint::text AS ms FROM bricx.org_domains WHERE id = $1",
          [c.id],
        )
      )[0]?.ms,
    );
    // Another check of the same (org, domain) holds the lock.
    const holder = await a.cell.pg.admin();
    let claims = 0;
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`org_domains:${org.id}:${c.domain}`],
      );
      const checker = createDomainChecker({
        database: a.app,
        directory: {
          claimDomain: (d, o) => {
            claims += 1;
            return writer.claimDomain(d, o);
          },
          releaseDomain: (d, o) => writer.releaseDomain(d, o),
        },
        lookup: { lookup: () => Promise.resolve("present") },
        schedule: DOMAIN_SCHEDULE,
        clock: { now: () => Date.now() },
      });
      const running = checker.check(ref(c), true, "lock-wait");
      // The check's cell transaction began before expires_at and now waits.
      let started: number | undefined;
      for (;;) {
        const waiting = await onCell<{ xs: string }>(
          a,
          `SELECT (floor(extract(epoch from xact_start) * 1000))::bigint::text AS xs
             FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        );
        if (waiting.length === 1) {
          started = Number(waiting[0]?.xs);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(started).toBeLessThan(expires);
      // Released only once the database clock has passed expires_at.
      for (;;) {
        const now = Number(
          (
            await onCell<{ ms: string }>(
              a,
              "SELECT (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text AS ms",
            )
          )[0]?.ms,
        );
        if (now >= expires) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await holder.query("COMMIT");
      expect(await running).toEqual({ outcome: "expired", answer: "present" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    expect(claims).toBe(0);
    expect(await holderOf(c.domain)).toBeUndefined();
    expect(await rowOf(c)).toMatchObject({
      status: "failed",
      end_reason: "expired",
      release_pending: true,
    });
  });

  test("expires_at still ahead at the locked re-read: verified (the boundary is the re-read's database clock, not the first read's)", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("boundary-early"), {
      expiresMs: 60_000,
    });
    publish(c, value(c));
    expect((await check(c)).outcome).toBe("verified");
    expect(await holderOf(c.domain)).toBe(org.id);
  });
});

describe("the directory failing inside the cell transaction (DW14)", () => {
  const checkerWith = (directory: DirectoryDomainWriter) =>
    createDomainChecker({
      database: a.app,
      directory,
      lookup,
      schedule: DOMAIN_SCHEDULE,
      clock: { now: () => Date.now() },
    });
  const untouched = async (c: Claim, before: Row | undefined) => {
    const after = await rowOf(c);
    expect(after).toMatchObject({
      status: "pending",
      scheduled_checks: before?.scheduled_checks,
      failed_checks: 0,
      first_failed: false,
      release_pending: false,
    });
    // The schedule did not move: still due, as before the check.
    expect(after?.next_in_ms).toBeLessThanOrEqual(0);
    expect(await auditOf(c)).toEqual([]);
    expect(await releasesOf(c)).toBe(0);
    expect(await holderOf(c.domain)).toBeUndefined();
  };

  test("unavailable (nothing listens): the check rejects; the claim stays pending, nothing counted, nothing held", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("dir-down"));
    publish(c, value(c));
    const before = await rowOf(c);
    const down = openDirectoryDomainWriter(
      {
        reveal: () =>
          "postgres://directory_domain_writer:x@127.0.0.1:1/bricx_directory",
      },
      { timeoutMs: 500 },
    );
    try {
      await expect(
        checkerWith(down).check(ref(c), true, "down"),
      ).rejects.toThrow();
    } finally {
      await down.close();
    }
    await untouched(c, before);
    // The next check, with the directory back, verifies it.
    expect((await check(c)).outcome).toBe("verified");
  });

  test("timeout (claim_domain() blocked past its statement timeout): the check rejects; the claim stays pending, nothing counted, nothing held", async () => {
    const org = await newOrg(a);
    const c = await newClaim(org, nextDomain("dir-slow"));
    publish(c, value(c));
    const before = await rowOf(c);
    const slow = openDirectoryDomainWriter(
      { reveal: () => cells.directoryUrl("directory_domain_writer") },
      { statementTimeoutMs: 1_000, queryTimeoutMs: 3_000 },
    );
    const owner = await cells.a.pg.connectAs(
      "directory_owner",
      "bricx_directory",
    );
    try {
      await owner.query("BEGIN");
      await owner.query(
        "LOCK TABLE directory.org_email_domains IN ACCESS EXCLUSIVE MODE",
      );
      const error = await checkerWith(slow)
        .check(ref(c), true, "slow")
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      // statement_timeout (57014), wherever the driver puts the SQLSTATE.
      const codeOf = (e: unknown): unknown =>
        typeof e === "object" && e !== null
          ? (Reflect.get(e, "code") ?? codeOf(Reflect.get(e, "cause")))
          : undefined;
      expect(codeOf(error)).toBe("57014");
    } finally {
      await owner.query("ROLLBACK").catch(() => undefined);
      await owner.end();
      await slow.close();
    }
    await untouched(c, before);
    expect((await check(c)).outcome).toBe("verified");
  });
});

describe("the sweep and the logs (DW9)", () => {
  test("the sweep settles due checks and owed releases; no log line carries a token or a domain", async () => {
    const org = await newOrg(b);
    const c = await newClaim(org, nextDomain("sweep"));
    publish(c, value(c));
    await processDomainJob(
      { name: DOMAINS_SWEEP, data: {}, attemptsMade: 0, opts: {} },
      b.deps,
    );
    expect((await rowOf(c))?.status).toBe("verified");
    const tokens = [
      ...(await onCell<{ token: string; domain: string }>(
        a,
        "SELECT token, domain FROM bricx.org_domains",
      )),
      ...(await onCell<{ token: string; domain: string }>(
        b,
        "SELECT token, domain FROM bricx.org_domains",
      )),
    ];
    const logs = JSON.stringify(logger.lines);
    expect(logger.lines.length).toBeGreaterThan(0);
    const audit = JSON.stringify([
      ...(await onCell(
        a,
        "SELECT before, after FROM bricx.audit_events WHERE entity_type = 'org.domain'",
      )),
      ...(await onCell(
        b,
        "SELECT before, after FROM bricx.audit_events WHERE entity_type = 'org.domain'",
      )),
    ]);
    for (const { token, domain } of tokens) {
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(domain);
      expect(audit).not.toContain(token);
    }
  });
});
