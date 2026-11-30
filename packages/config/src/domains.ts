// E-mail domain verification (P6-06d, ADR 0086; owner rulings D3, D4, D7,
// D8). The limits and the schedule are config defaults, not region
// configuration, and apps/api and apps/worker hold no literal of them.
// - DOMAIN_LIMITS (D7): per organisation, open verified and pending claims
//   (count limits: 409 email_domain.limit_reached) and claims created in a
//   rolling 24 h (the quota: 429 email_domain.claim_quota); per claim, the manual
//   check cooldown and daily cap (429 rate_limited).
// - DOMAIN_SCHEDULE (D4, D8): the pending claim's TTL and check slots, the
//   verified domain's re-check period, and the release rule (3 definitive
//   failures of scheduled re-checks spanning at least 14 days).
// - parseDnsResolvers() (D3): DNS_RESOLVERS, at least two DISTINCT IP
//   addresses, each with an optional port; production refuses a port and
//   any loopback, private, link-local or unspecified address.
// Client-safe like load.ts: no Node built-in import, nothing read at load.

export interface DomainLimits {
  /** Open verified claims per organisation. */
  readonly maxVerified: number;
  /** Open pending claims per organisation. */
  readonly maxPending: number;
  /** Claims created per organisation in the rolling window (every status counts). */
  readonly maxClaimsPerWindow: number;
  readonly claimWindowMs: number;
  /** Least time between two manual checks of one claim. */
  readonly manualCooldownMs: number;
  /** Manual checks of one claim per manual window. */
  readonly maxManualPerWindow: number;
  readonly manualWindowMs: number;
  /** Claims one list answers (newest first). */
  readonly listCap: number;
  /** How long an ended claim stays in the list. */
  readonly listEndedMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DOMAIN_LIMITS: DomainLimits = Object.freeze({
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

export interface DomainSchedule {
  /** A pending claim's life (D8). */
  readonly pendingTtlMs: number;
  /** Offsets from the claim's creation of its first scheduled checks. */
  readonly pendingSlotsMs: readonly number[];
  /** After the slots, a pending claim is checked this often until it expires. */
  readonly pendingEveryMs: number;
  /** A verified domain is re-checked this often (D4). */
  readonly recheckEveryMs: number;
  /** A transient answer at a scheduled check of a verified domain retries after this. */
  readonly transientRetryMs: number;
  /** Definitive failures of scheduled re-checks that release a domain... */
  readonly releaseFailures: number;
  /** ...when at least this long after the first of them (D4). */
  readonly releaseSpanMs: number;
}

export const DOMAIN_SCHEDULE: DomainSchedule = Object.freeze({
  pendingTtlMs: 7 * DAY,
  pendingSlotsMs: Object.freeze([
    MINUTE,
    5 * MINUTE,
    15 * MINUTE,
    HOUR,
    3 * HOUR,
    6 * HOUR,
  ]),
  pendingEveryMs: 12 * HOUR,
  recheckEveryMs: 7 * DAY,
  transientRetryMs: HOUR,
  releaseFailures: 3,
  releaseSpanMs: 14 * DAY,
});

/** One resolver: an IP address and the port it answers on. */
export interface DnsResolver {
  /** IPv4 dotted quad or IPv6 (no brackets), as written. */
  readonly address: string;
  readonly port: number;
}

export type DnsResolversCode =
  | "resolvers_malformed"
  | "resolvers_too_few"
  | "resolvers_not_distinct"
  | "resolver_port_in_production"
  | "resolver_not_public";

/** The longest DNS_RESOLVERS value read. */
export const DNS_RESOLVERS_MAX = 512;
/** Most resolvers in DNS_RESOLVERS. */
export const DNS_RESOLVERS_MAX_COUNT = 4;

const IPV4 =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^[0-9a-f:]{2,39}$/i;

function isIpv6(value: string): boolean {
  if (!IPV6.test(value) || !value.includes(":")) return false;
  const halves = value.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h === "" ? [] : h.split(":")));
  if (groups.some((g) => g.length === 0 || g.length > 4)) return false;
  return halves.length === 2 ? groups.length < 8 : groups.length === 8;
}

/** Whether an IPv4 address is loopback, private, link-local, CGNAT, unspecified or reserved. */
function isNonPublicIpv4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** Whether an IPv6 address is loopback, unspecified, link-local, unique-local or mapped. */
function isNonPublicIpv6(address: string): boolean {
  const lower = address.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    /^fe[89ab]/.test(lower) ||
    /^f[cd]/.test(lower) ||
    lower.startsWith("::ffff:") ||
    lower.startsWith("ff")
  );
}

function parseOne(entry: string): DnsResolver | undefined {
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(entry);
  if (bracketed !== null) {
    const address = bracketed[1] ?? "";
    const port = bracketed[2] === undefined ? 53 : Number(bracketed[2]);
    return isIpv6(address) && port >= 1 && port <= 65_535
      ? { address, port }
      : undefined;
  }
  if (isIpv6(entry)) return { address: entry, port: 53 };
  const v4 = /^([0-9.]+)(?::(\d{1,5}))?$/.exec(entry);
  if (v4 === null) return undefined;
  const address = v4[1] ?? "";
  const port = v4[2] === undefined ? 53 : Number(v4[2]);
  return IPV4.test(address) && port >= 1 && port <= 65_535
    ? { address, port }
    : undefined;
}

/**
 * DNS_RESOLVERS, parsed (D3): a comma-separated list of 2 to 4 entries,
 * `a.b.c.d`, `a.b.c.d:port`, an IPv6 address or `[v6]:port`, with
 * pairwise distinct addresses. In production no port is allowed and every
 * address must be public. A code, never a value.
 */
export function parseDnsResolvers(
  value: string,
  production: boolean,
):
  | { readonly resolvers: readonly DnsResolver[] }
  | { readonly code: DnsResolversCode } {
  if (typeof value !== "string" || value.length > DNS_RESOLVERS_MAX) {
    return { code: "resolvers_malformed" };
  }
  const entries = value.split(",").map((e) => e.trim());
  if (entries.length > DNS_RESOLVERS_MAX_COUNT) {
    return { code: "resolvers_malformed" };
  }
  const resolvers: DnsResolver[] = [];
  for (const entry of entries) {
    const resolver = parseOne(entry);
    if (resolver === undefined) return { code: "resolvers_malformed" };
    resolvers.push(resolver);
  }
  if (resolvers.length < 2) return { code: "resolvers_too_few" };
  const addresses = new Set(resolvers.map((r) => r.address.toLowerCase()));
  if (addresses.size !== resolvers.length) {
    return { code: "resolvers_not_distinct" };
  }
  if (production) {
    if (
      entries.some((e) => /^\[.*\]:\d+$/.test(e) || /^[0-9.]+:\d+$/.test(e))
    ) {
      return { code: "resolver_port_in_production" };
    }
    if (
      resolvers.some((r) =>
        r.address.includes(":")
          ? isNonPublicIpv6(r.address)
          : isNonPublicIpv4(r.address),
      )
    ) {
      return { code: "resolver_not_public" };
    }
  }
  return { resolvers: Object.freeze(resolvers.map((r) => Object.freeze(r))) };
}
