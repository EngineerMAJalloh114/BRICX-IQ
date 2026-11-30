// P6-06d (ADR 0086): the shared domain rules, without a database.
// - normaliseDomain() (DW1, owner condition 4): IDN to punycode, case,
//   one trailing dot, the 232 limit, IP literals, single labels, reserved
//   suffixes, free-mail domains, and the shapes condition 4 names (a..b, a
//   leading dot, a label over 63, an underscore, *.x.com, invalid
//   punycode). Exact domains only: a subdomain of a free-mail domain is
//   not free-mail (S16: nothing matches a subdomain).
// - txtHasToken() (DW3, DW8; sabotages S4 and condition 8): one whole
//   record, chunks joined, exact and case-sensitive; at most 50 records
//   and 4 KB read.
// - nextPendingCheck() (D8): the slots, then every 12 h, never past the
//   expiry.
// - FREE_MAIL_DOMAINS (D2): the one list, sorted, unique, each a valid
//   domain the normaliser refuses as free_mail.
// - The claim statements over a fake transaction: the checks before any
//   SQL and the row validation (the SQL itself: migration-0016.int).
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, test } from "vitest";
import type { Tx } from "../src/database.js";
import {
  CLAIM_STATUSES,
  DOMAIN_INPUT_MAX,
  DOMAIN_MAX,
  DomainsError,
  END_REASONS,
  FREE_MAIL_DOMAINS,
  MAX_DOMAINS_DUE,
  MAX_TXT_BYTES,
  MAX_TXT_RECORDS,
  RECORD_LABEL,
  RECORD_VALUE_PREFIX,
  RESERVED_SUFFIXES,
  databaseClockMs,
  domainsDue,
  endClaim,
  endOrgDomains,
  lockClaimKey,
  nextPendingCheck,
  normaliseDomain,
  openClaimExists,
  readClaim,
  recordCheck,
  recordName,
  recordValue,
  setReleasePending,
  txtHasToken,
  verifyClaim,
} from "../src/domains.js";

const ID = "0199e1b4-0000-7000-8000-000000000201";
const ORG = "0199e1b4-0000-7000-8000-0000000002a1";
const USER = "0199e1b4-0000-7000-8000-000000000202";
const AT = "2026-11-16T12:00:00.000Z";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

const dialect = new PgDialect();

const noSql = {
  execute: () => {
    throw new Error("SQL must not run");
  },
} as unknown as Tx;

function fakeTx(answers: unknown[][]) {
  const seen: { sql: string; params: unknown[] }[] = [];
  const tx = {
    execute: (query: SQL) => {
      const built = dialect.sqlToQuery(query);
      seen.push({ sql: built.sql, params: built.params });
      const rows = answers.shift();
      if (rows === undefined) throw new Error("unexpected SQL");
      return Promise.resolve({ rows });
    },
  } as unknown as Tx;
  return { tx, seen };
}

async function codeOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error instanceof DomainsError ? error.code : error;
  }
  return undefined;
}

const ok = (domain: string) => ({ ok: true, domain });
const refused = (reason: string) => ({ ok: false, reason });

describe("normaliseDomain() (DW1)", () => {
  test("lower case, one trailing dot stripped, punycode for an IDN", () => {
    expect(normaliseDomain("Example.COM")).toEqual(ok("example.com"));
    expect(normaliseDomain("example.com.")).toEqual(ok("example.com"));
    expect(normaliseDomain("Bücher-Bau.com")).toEqual(
      ok("xn--bcher-bau-q9a.com"),
    );
    expect(normaliseDomain("xn--bcher-bau-q9a.com")).toEqual(
      ok("xn--bcher-bau-q9a.com"),
    );
    expect(normaliseDomain("例え.jp")).toEqual(ok("xn--r8jz45g.jp"));
    expect(normaliseDomain("a-b.co.uk")).toEqual(ok("a-b.co.uk"));
  });

  test("condition 4: a..b, a leading dot, a label over 63, an underscore, *.x.com and invalid punycode are invalid", () => {
    for (const input of [
      "a..b",
      "a..b.com",
      ".a.com",
      `${"a".repeat(64)}.com`,
      "a_b.com",
      "_dmarc.example.com",
      "*.x.com",
      "xn--zz.com",
      "xn--.com",
      "ab--cd.com",
    ]) {
      expect(normaliseDomain(input), input).toEqual(refused("invalid"));
    }
    expect(normaliseDomain(`${"a".repeat(63)}.com`).ok).toBe(true);
  });

  test("refuses a non-string, empty, oversized or single-label input and two trailing dots", () => {
    for (const input of [
      undefined,
      null,
      42,
      {},
      ["example.com"],
      "",
      ".",
      "com",
      "localhost",
      "example.com..",
      "-a.com",
      "a-.com",
      "a.-b.com",
    ]) {
      expect(normaliseDomain(input)).toEqual(refused("invalid"));
    }
    expect(normaliseDomain("a".repeat(DOMAIN_INPUT_MAX + 1))).toEqual(
      refused("invalid"),
    );
  });

  test("the 232-character limit: the TXT name fits in 253", () => {
    const head = ["a", "b", "c"].map((c) => c.repeat(63)).join(".");
    const exact = `${head}.${"d".repeat(36)}.com`;
    expect(exact.length).toBe(DOMAIN_MAX);
    expect(normaliseDomain(exact)).toEqual(ok(exact));
    expect(recordName(exact).length).toBeLessThanOrEqual(253);
    const over = `${head}.${"d".repeat(37)}.com`;
    expect(over.length).toBe(DOMAIN_MAX + 1);
    expect(normaliseDomain(over)).toEqual(refused("invalid"));
  });

  test("no IP literal, URL syntax, port, user or wildcard reaches the resolver (S5)", () => {
    for (const input of [
      "127.0.0.1",
      "10.0.0.1",
      "1.2.3.4",
      "[::1]",
      "::1",
      "0x7f.1",
      "example.com:53",
      "user@example.com",
      "http://example.com",
      "example.com/x",
      "example.com?x",
      "example.com#x",
      "exa mple.com",
      "example.com\n",
      "exa%6dple.com",
      "*",
      "example.com,other.com",
    ]) {
      expect(normaliseDomain(input).ok, input).toBe(false);
    }
    expect(normaliseDomain("1.2.3.4")).toEqual(refused("invalid"));
  });

  test("reserved and internal suffixes are refused as reserved", () => {
    for (const suffix of RESERVED_SUFFIXES) {
      expect(normaliseDomain(`corp-mail.${suffix}`)).toEqual(
        refused("reserved"),
      );
    }
    expect(normaliseDomain("example.Local.")).toEqual(refused("reserved"));
    expect(RESERVED_SUFFIXES).toContain("localhost");
    expect(RESERVED_SUFFIXES).toContain("onion");
    expect(Object.isFrozen(RESERVED_SUFFIXES)).toBe(true);
  });

  test("a free-mail domain is refused exactly; its subdomain is not free-mail (S16)", () => {
    expect(normaliseDomain("gmail.com")).toEqual(refused("free_mail"));
    expect(normaliseDomain("GMAIL.COM.")).toEqual(refused("free_mail"));
    expect(normaliseDomain("sub.gmail.com")).toEqual(ok("sub.gmail.com"));
    expect(normaliseDomain("notgmail.com")).toEqual(ok("notgmail.com"));
  });

  test("never echoes the input in a refusal", () => {
    const answer = normaliseDomain("secret-value_here.com");
    expect(JSON.stringify(answer)).not.toContain("secret");
  });
});

describe("FREE_MAIL_DOMAINS (D2: the one list)", () => {
  test("frozen, sorted, unique, lower case, each a valid domain refused as free_mail", () => {
    expect(Object.isFrozen(FREE_MAIL_DOMAINS)).toBe(true);
    expect(FREE_MAIL_DOMAINS.length).toBeGreaterThan(100);
    expect([...FREE_MAIL_DOMAINS].sort()).toEqual([...FREE_MAIL_DOMAINS]);
    expect(new Set(FREE_MAIL_DOMAINS).size).toBe(FREE_MAIL_DOMAINS.length);
    for (const domain of FREE_MAIL_DOMAINS) {
      expect(domain).toBe(domain.toLowerCase());
      expect(normaliseDomain(domain), domain).toEqual(refused("free_mail"));
    }
    for (const domain of [
      "gmail.com",
      "outlook.com",
      "yahoo.com",
      "icloud.com",
    ]) {
      expect(FREE_MAIL_DOMAINS).toContain(domain);
    }
  });
});

describe("the TXT record (DW3, DW8)", () => {
  test("name and value", () => {
    expect(RECORD_LABEL).toBe("_bricx-verification");
    expect(recordName("example.com")).toBe("_bricx-verification.example.com");
    expect(RECORD_VALUE_PREFIX).toBe("bricx-verification=");
    expect(recordValue(TOKEN)).toBe(`bricx-verification=${TOKEN}`);
  });

  test("one whole record, chunks joined, matches", () => {
    const value = recordValue(TOKEN);
    expect(txtHasToken([[value]], TOKEN)).toBe(true);
    expect(txtHasToken([["v=spf1 -all"], [value]], TOKEN)).toBe(true);
    expect(
      txtHasToken(
        [[value.slice(0, 10), value.slice(10, 30), value.slice(30)]],
        TOKEN,
      ),
    ).toBe(true);
  });

  test("exact and case-sensitive: a different case, a substring, a prefix or suffix, another token never match (S4, condition 8)", () => {
    const value = recordValue(TOKEN);
    expect(txtHasToken([[value.toLowerCase()]], TOKEN)).toBe(false);
    expect(txtHasToken([[value.toUpperCase()]], TOKEN)).toBe(false);
    expect(
      txtHasToken([[`bricx-verification=${TOKEN.toLowerCase()}`]], TOKEN),
    ).toBe(false);
    expect(txtHasToken([[` ${value}`]], TOKEN)).toBe(false);
    expect(txtHasToken([[`${value} `]], TOKEN)).toBe(false);
    expect(txtHasToken([[`x${value}`]], TOKEN)).toBe(false);
    expect(txtHasToken([[`${value}x`]], TOKEN)).toBe(false);
    expect(txtHasToken([[TOKEN]], TOKEN)).toBe(false);
    expect(txtHasToken([[value, "extra"]], TOKEN)).toBe(false);
    expect(txtHasToken([[value.slice(0, 20)], [value.slice(20)]], TOKEN)).toBe(
      false,
    );
    const other = `${TOKEN.slice(0, 42)}z`;
    expect(txtHasToken([[recordValue(other)]], TOKEN)).toBe(false);
  });

  test("a malformed token or answer never matches", () => {
    expect(txtHasToken([[recordValue("short")]], "short")).toBe(false);
    expect(txtHasToken([[recordValue(`${TOKEN}=`)]], `${TOKEN}=`)).toBe(false);
    expect(
      txtHasToken("nope" as unknown as readonly (readonly string[])[], TOKEN),
    ).toBe(false);
    expect(
      txtHasToken(
        [
          "nope",
          [1, recordValue(TOKEN)],
        ] as unknown as readonly (readonly string[])[],
        TOKEN,
      ),
    ).toBe(true);
  });

  test("bounds: only the first 50 records and 4 KB are read", () => {
    const value = recordValue(TOKEN);
    const filler = Array.from({ length: MAX_TXT_RECORDS }, () => ["x"]);
    expect(txtHasToken([...filler.slice(1), [value]], TOKEN)).toBe(true);
    expect(txtHasToken([...filler, [value]], TOKEN)).toBe(false);
    const big = ["y".repeat(MAX_TXT_BYTES)];
    expect(txtHasToken([big, [value]], TOKEN)).toBe(false);
    const almost = ["y".repeat(MAX_TXT_BYTES - value.length)];
    expect(txtHasToken([almost, [value]], TOKEN)).toBe(true);
  });
});

describe("nextPendingCheck() (D8)", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const slots = [MIN, 5 * MIN, 15 * MIN, HOUR, 3 * HOUR, 6 * HOUR];
  const created = Date.parse(AT);
  const expires = created + 7 * 24 * HOUR;

  test("the slots, then every 12 h, never past the expiry", () => {
    expect(nextPendingCheck(created, expires, 0, slots, 12 * HOUR)).toBe(
      created + MIN,
    );
    expect(nextPendingCheck(created, expires, 5, slots, 12 * HOUR)).toBe(
      created + 6 * HOUR,
    );
    expect(nextPendingCheck(created, expires, 6, slots, 12 * HOUR)).toBe(
      created + 18 * HOUR,
    );
    expect(nextPendingCheck(created, expires, 7, slots, 12 * HOUR)).toBe(
      created + 30 * HOUR,
    );
    expect(nextPendingCheck(created, expires, 1000, slots, 12 * HOUR)).toBe(
      expires,
    );
    expect(nextPendingCheck(created, expires, -3, slots, 12 * HOUR)).toBe(
      created + MIN,
    );
    expect(nextPendingCheck(created, expires, 0, [], 12 * HOUR)).toBe(
      created + 12 * HOUR,
    );
  });
});

describe("claim statements (fake transaction)", () => {
  const row = {
    id: ID,
    org_id: ORG,
    domain: "example.com",
    token: TOKEN,
    status: "pending",
    end_reason: null,
    created_by: USER,
    created_at: "1000",
    expires_at: "2000",
    next_check_at: "1500",
    last_checked_at: null,
    scheduled_checks: 0,
    failed_checks: 0,
    first_failed_at: null,
    verified_at: null,
    release_pending: false,
    now_ms: "1200",
  };

  test("refuse a bad id or instant before any SQL", async () => {
    expect(await codeOf(() => readClaim(noSql, "x", false))).toBe("invalid_id");
    expect(await codeOf(() => lockClaimKey(noSql, "x", "a.com"))).toBe(
      "invalid_id",
    );
    expect(await codeOf(() => openClaimExists(noSql, "x", "a.com"))).toBe(
      "invalid_id",
    );
    expect(
      await codeOf(() =>
        recordCheck(noSql, ID, {
          scheduledChecks: 1,
          nextCheckAtMs: -1,
          failedChecks: 0,
          firstFailedAtMs: null,
        }),
      ),
    ).toBe("invalid_instant");
    expect(
      await codeOf(() =>
        verifyClaim(noSql, ID, { scheduledChecks: 1, nextCheckAtMs: 1.5 }),
      ),
    ).toBe("invalid_instant");
    expect(
      await codeOf(() =>
        endOrgDomains(noSql, { orgId: ORG, now: "2026-11-16" }),
      ),
    ).toBe("invalid_instant");
    expect(
      await codeOf(() => endOrgDomains(noSql, { orgId: "x", now: AT })),
    ).toBe("invalid_id");
    expect(await codeOf(() => setReleasePending(noSql, "x", true))).toBe(
      "invalid_id",
    );
    await expect(domainsDue(noSql, 0)).rejects.toThrow(RangeError);
    await expect(domainsDue(noSql, MAX_DOMAINS_DUE + 1)).rejects.toThrow(
      RangeError,
    );
    const error = new DomainsError("invalid_id");
    expect(error.message).toBe("domains: invalid_id");
    expect(error.name).toBe("DomainsError");
  });

  test("readClaim(): the row in ms, FOR UPDATE only when locking; a bad row is invalid_result", async () => {
    const { tx, seen } = fakeTx([[row], [], [{ ...row, status: "odd" }]]);
    expect(await readClaim(tx, ID, true)).toMatchObject({
      id: ID,
      status: "pending",
      createdAtMs: 1000,
      expiresAtMs: 2000,
      nextCheckAtMs: 1500,
      lastCheckedAtMs: null,
      nowMs: 1200,
    });
    expect(seen[0]?.sql).toContain("FOR UPDATE");
    expect(await readClaim(tx, ID, false)).toBeUndefined();
    expect(seen[1]?.sql).not.toContain("FOR UPDATE");
    expect(await codeOf(() => readClaim(tx, ID, false))).toBe("invalid_result");
  });

  test("databaseClockMs(): clock_timestamp() in ms, not the transaction's now(); a bad answer is invalid_result (decision 1)", async () => {
    const { tx, seen } = fakeTx([[{ now_ms: "1234" }], [{ now_ms: "x" }], []]);
    expect(await databaseClockMs(tx)).toBe(1234);
    expect(seen[0]?.sql).toContain("clock_timestamp()");
    expect(seen[0]?.sql).not.toContain("now()");
    expect(await codeOf(() => databaseClockMs(tx))).toBe("invalid_result");
    expect(await codeOf(() => databaseClockMs(tx))).toBe("invalid_result");
  });

  test("endClaim() reports whether an open claim ended; endOrgDomains() maps the rows", async () => {
    const { tx, seen } = fakeTx([
      [{ id: ID }],
      [],
      [{ id: ID, domain: "example.com", created_by: USER, was: "verified" }],
    ]);
    expect(
      await endClaim(tx, ID, {
        status: "failed",
        endReason: "expired",
        releasePending: true,
        checked: false,
      }),
    ).toBe(true);
    expect(seen[0]?.sql).toContain("status IN ('pending', 'verified')");
    expect(
      await endClaim(tx, ID, {
        status: "removed",
        endReason: "removed_by_admin",
        releasePending: true,
        checked: false,
      }),
    ).toBe(false);
    expect(await endOrgDomains(tx, { orgId: ORG, now: AT })).toEqual([
      { id: ID, domain: "example.com", was: "verified", createdBy: USER },
    ]);
  });

  test("domainsDue(): checks and releases only", async () => {
    const { tx } = fakeTx([
      [{ id: ID, org_id: ORG, created_by: USER, kind: "check" }],
      [{ id: ID, org_id: ORG, created_by: USER, kind: "drop" }],
    ]);
    expect(await domainsDue(tx, 10)).toEqual([
      { id: ID, orgId: ORG, createdBy: USER, kind: "check" },
    ]);
    expect(await codeOf(() => domainsDue(tx, 10))).toBe("invalid_result");
  });

  test("the statuses and end reasons are the migration's", () => {
    expect(CLAIM_STATUSES).toEqual([
      "pending",
      "verified",
      "failed",
      "removed",
      "released",
    ]);
    expect(END_REASONS).toEqual([
      "expired",
      "held_elsewhere",
      "org_archived",
      "removed_by_admin",
      "reverification_failed",
    ]);
  });
});
