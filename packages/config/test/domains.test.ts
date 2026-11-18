// P6-06d (ADR 0086; owner rulings D3, D4, D7, D8): the domain limits, the
// schedule and the resolvers.
// - DOMAIN_LIMITS (D7): 20 verified, 5 pending, 20 claims a rolling 24 h,
//   a 60 s manual cooldown and 30 manual checks a day per claim; lists cap
//   at 100 and keep an ended claim 30 days.
// - DOMAIN_SCHEDULE (D4, D8): a 7-day pending life, checks at 1, 5, 15
//   minutes, 1, 3, 6 hours then every 12 h; a verified domain re-checked
//   every 7 days, a transient answer retried in an hour; 3 definitive
//   failures spanning at least 14 days release it.
// - parseDnsResolvers() (D3, DW8): 2-4 DISTINCT addresses, IPv4 or IPv6,
//   an optional port outside production; production refuses a port and
//   any loopback, private, link-local, CGNAT, unspecified, multicast or
//   mapped address. A code, never a value.
// - The worker loader: DNS_RESOLVERS and DIRECTORY_DOMAIN_DATABASE_URL are
//   required in production; elsewhere both unset means no domain check
//   (domains undefined: fail closed); the URL is a Secret.
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/api.js";
import {
  DNS_RESOLVERS_MAX,
  DNS_RESOLVERS_MAX_COUNT,
  DOMAIN_LIMITS,
  DOMAIN_SCHEDULE,
  parseDnsResolvers,
} from "../src/domains.js";
import { loadWorkerConfig } from "../src/worker.js";
import { devWorkerEnv, prodWorkerEnv, without } from "./env.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function problemsOf(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems.map((p) => `${p.key}:${p.code}`);
  }
  return [];
}

const codeOf = (value: string, production: boolean): string | undefined => {
  const parsed = parseDnsResolvers(value, production);
  return "code" in parsed ? parsed.code : undefined;
};

describe("DOMAIN_LIMITS (D7)", () => {
  it("are the ruled values, frozen", () => {
    expect(DOMAIN_LIMITS).toEqual({
      maxVerified: 20,
      maxPending: 5,
      maxClaimsPerWindow: 20,
      claimWindowMs: DAY,
      manualCooldownMs: MINUTE,
      maxManualPerWindow: 30,
      manualWindowMs: DAY,
      listCap: 100,
      listEndedMs: 30 * DAY,
    });
    expect(Object.isFrozen(DOMAIN_LIMITS)).toBe(true);
  });
});

describe("DOMAIN_SCHEDULE (D4, D8)", () => {
  it("is the ruled schedule, frozen", () => {
    expect(DOMAIN_SCHEDULE).toEqual({
      pendingTtlMs: 7 * DAY,
      pendingSlotsMs: [
        MINUTE,
        5 * MINUTE,
        15 * MINUTE,
        HOUR,
        3 * HOUR,
        6 * HOUR,
      ],
      pendingEveryMs: 12 * HOUR,
      recheckEveryMs: 7 * DAY,
      transientRetryMs: HOUR,
      releaseFailures: 3,
      releaseSpanMs: 14 * DAY,
    });
    expect(Object.isFrozen(DOMAIN_SCHEDULE)).toBe(true);
    expect(Object.isFrozen(DOMAIN_SCHEDULE.pendingSlotsMs)).toBe(true);
    // Three weekly re-checks span exactly the 14 days the release needs.
    expect(
      (DOMAIN_SCHEDULE.releaseFailures - 1) * DOMAIN_SCHEDULE.recheckEveryMs,
    ).toBe(DOMAIN_SCHEDULE.releaseSpanMs);
  });
});

describe("parseDnsResolvers() (D3)", () => {
  it("parses 2-4 entries: IPv4, IPv6, ports outside production", () => {
    expect(parseDnsResolvers("1.1.1.1,8.8.8.8", true)).toEqual({
      resolvers: [
        { address: "1.1.1.1", port: 53 },
        { address: "8.8.8.8", port: 53 },
      ],
    });
    expect(
      parseDnsResolvers(" 127.0.0.1:5353 , 127.0.0.2:5353 ", false),
    ).toEqual({
      resolvers: [
        { address: "127.0.0.1", port: 5353 },
        { address: "127.0.0.2", port: 5353 },
      ],
    });
    expect(
      parseDnsResolvers(
        "2606:4700:4700::1111,[2001:4860:4860::8888]:53",
        false,
      ),
    ).toEqual({
      resolvers: [
        { address: "2606:4700:4700::1111", port: 53 },
        { address: "2001:4860:4860::8888", port: 53 },
      ],
    });
    const parsed = parseDnsResolvers("1.1.1.1,8.8.8.8,9.9.9.9,8.8.4.4", true);
    expect("resolvers" in parsed && parsed.resolvers.length).toBe(4);
    expect("resolvers" in parsed && Object.isFrozen(parsed.resolvers)).toBe(
      true,
    );
  });

  it("refuses one resolver, a repeated address and too many (S3: one resolver never suffices)", () => {
    expect(codeOf("1.1.1.1", false)).toBe("resolvers_too_few");
    expect(codeOf("1.1.1.1,1.1.1.1", false)).toBe("resolvers_not_distinct");
    expect(codeOf("127.0.0.1:53,127.0.0.1:5353", false)).toBe(
      "resolvers_not_distinct",
    );
    expect(codeOf("2001:db8::1,2001:DB8::1", false)).toBe(
      "resolvers_not_distinct",
    );
    expect(DNS_RESOLVERS_MAX_COUNT).toBe(4);
    expect(codeOf("1.1.1.1,8.8.8.8,9.9.9.9,8.8.4.4,1.0.0.1", true)).toBe(
      "resolvers_malformed",
    );
  });

  it.each([
    "",
    ",",
    "1.1.1.1,",
    "1.1.1.256,8.8.8.8",
    "1.1.1,8.8.8.8",
    "dns.google,8.8.8.8",
    "1.1.1.1:0,8.8.8.8",
    "1.1.1.1:65536,8.8.8.8",
    "1.1.1.1:x,8.8.8.8",
    "[1.1.1.1]:53,8.8.8.8",
    "[::1,8.8.8.8",
    "1::2::3,8.8.8.8",
    "1:2:3:4:5:6:7:8:9,8.8.8.8",
    "12345::1,8.8.8.8",
    "https://1.1.1.1,8.8.8.8",
    "01.1.1.1,8.8.8.8",
  ])("refuses %j as malformed", (value) => {
    expect(codeOf(value, false)).toBe("resolvers_malformed");
  });

  it("refuses an oversized value before splitting it", () => {
    expect(codeOf(`1.1.1.1,${"8".repeat(DNS_RESOLVERS_MAX)}`, false)).toBe(
      "resolvers_malformed",
    );
    expect(codeOf(42 as unknown as string, false)).toBe("resolvers_malformed");
  });

  it("production: no port, public addresses only", () => {
    expect(codeOf("1.1.1.1:53,8.8.8.8", true)).toBe(
      "resolver_port_in_production",
    );
    expect(codeOf("[2001:4860:4860::8888]:53,8.8.8.8", true)).toBe(
      "resolver_port_in_production",
    );
    for (const address of [
      "0.0.0.0",
      "10.0.0.2",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.2",
      "172.31.255.255",
      "192.168.1.1",
      "224.0.0.251",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "fd00::2",
      "fc00::1",
      "::ffff:127.0.0.1".replace("127.0.0.1", "7f00:1"),
      "ff02::1",
    ]) {
      expect(codeOf(`${address},8.8.8.8`, true), address).toBe(
        "resolver_not_public",
      );
      expect(codeOf(`${address},8.8.8.8`, false), address).toBeUndefined();
    }
    for (const address of [
      "172.15.0.1",
      "172.32.0.1",
      "100.128.0.1",
      "9.9.9.9",
    ]) {
      expect(codeOf(`${address},8.8.8.8`, true), address).toBeUndefined();
    }
  });

  it("names no value in a refusal", () => {
    const parsed = parseDnsResolvers("10.9.8.7,10.9.8.7", true);
    expect(JSON.stringify(parsed)).not.toContain("10.9.8.7");
  });
});

describe("the worker's domain keys (D3, C6)", () => {
  it("development without them: no domain check (fail closed)", () => {
    expect(loadWorkerConfig(devWorkerEnv).domains).toBeUndefined();
    expect(
      loadWorkerConfig({ ...devWorkerEnv, DNS_RESOLVERS: "1.1.1.1,8.8.8.8" })
        .domains,
    ).toBeUndefined();
  });

  it("both set: the resolvers and the directory URL as a Secret", () => {
    const config = loadWorkerConfig({
      ...devWorkerEnv,
      DNS_RESOLVERS: "127.0.0.1:5353,127.0.0.2:5353",
      DIRECTORY_DOMAIN_DATABASE_URL:
        "postgres://directory_domain_writer:test-password-777@127.0.0.1:5432/bricx_directory",
    });
    expect(config.domains?.resolvers).toEqual([
      { address: "127.0.0.1", port: 5353 },
      { address: "127.0.0.2", port: 5353 },
    ]);
    expect(config.domains?.directoryUrl.reveal()).toContain(
      "directory_domain_writer",
    );
    expect(JSON.stringify(config)).not.toContain("test-password-777");
  });

  it("production requires both and refuses a private or ported resolver", () => {
    expect(loadWorkerConfig(prodWorkerEnv).domains?.resolvers).toHaveLength(2);
    expect(
      problemsOf(() =>
        loadWorkerConfig(without(prodWorkerEnv, "DNS_RESOLVERS")),
      ),
    ).toContain("DNS_RESOLVERS:required_in_production");
    expect(
      problemsOf(() =>
        loadWorkerConfig(
          without(prodWorkerEnv, "DIRECTORY_DOMAIN_DATABASE_URL"),
        ),
      ),
    ).toContain("DIRECTORY_DOMAIN_DATABASE_URL:required_in_production");
    expect(
      problemsOf(() =>
        loadWorkerConfig({
          ...prodWorkerEnv,
          DNS_RESOLVERS: "10.0.0.2,8.8.8.8",
        }),
      ),
    ).toContain("DNS_RESOLVERS:resolver_not_public");
    expect(
      problemsOf(() =>
        loadWorkerConfig({ ...prodWorkerEnv, DNS_RESOLVERS: "8.8.8.8" }),
      ),
    ).toContain("DNS_RESOLVERS:resolvers_too_few");
    expect(
      problemsOf(() =>
        loadWorkerConfig({
          ...prodWorkerEnv,
          DNS_RESOLVERS: "1.1.1.1:5353,8.8.8.8",
        }),
      ),
    ).toContain("DNS_RESOLVERS:resolver_port_in_production");
  });

  it("development refuses a malformed value too", () => {
    expect(
      problemsOf(() =>
        loadWorkerConfig({ ...devWorkerEnv, DNS_RESOLVERS: "8.8.8.8,8.8.8.8" }),
      ),
    ).toContain("DNS_RESOLVERS:resolvers_not_distinct");
  });
});
