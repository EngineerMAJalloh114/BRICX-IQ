// The TXT lookup of a domain claim (P6-06d, ADR 0086, owner ruling D3):
// node:dns/promises Resolver (built in, no dependency), one per configured
// resolver (DNS_RESOLVERS: at least two DISTINCT addresses), each with
// setServers() from the config only, a 3-second timeout and 2 tries, and
// only resolveTxt() of _bricx-verification.<domain>.
// - One resolver's answer: present (one whole record, chunks joined,
//   equals bricx-verification=<token>, exact and case-sensitive, within
//   the first 50 records and 4 KB: @bricx/db/domains txtHasToken), absent
//   (a definitive answer: NXDOMAIN, no data, or records without the
//   value) or transient (anything else: a timeout, SERVFAIL, a refusal).
// - The lookup's answer: present only if EVERY resolver says present,
//   absent only if every resolver says absent, else transient (never
//   counted as a failure, DW13).
// The domain was normalised at the claim (an LDH name, never an IP
// literal) and is checked again here. Never logs; errors carry no value.
import { Resolver } from "node:dns/promises";
import type { DnsResolver } from "@bricx/config/domains";
import { normaliseDomain, recordName, txtHasToken } from "@bricx/db/domains";

export type LookupAnswer = "present" | "absent" | "transient";

export interface TxtLookup {
  /** Whether the claim's record is published, as every resolver sees it. */
  lookup(domain: string, token: string): Promise<LookupAnswer>;
}

/** The per-resolver timeout (ms) and tries. */
export const DNS_TIMEOUT_MS = 3_000;
export const DNS_TRIES = 2;

/** The codes of a definitive "no such record" answer. */
const DEFINITIVE: ReadonlySet<string> = new Set(["ENOTFOUND", "ENODATA"]);

/** The address as setServers() takes it: a port only when not 53. */
export function serverOf(resolver: DnsResolver): string {
  if (resolver.port === 53) return resolver.address;
  return resolver.address.includes(":")
    ? `[${resolver.address}]:${String(resolver.port)}`
    : `${resolver.address}:${String(resolver.port)}`;
}

/** One resolver's TXT records for `name`, reduced to an answer. */
export async function askOne(
  resolver: Pick<Resolver, "resolveTxt">,
  name: string,
  token: string,
): Promise<LookupAnswer> {
  try {
    const records = await resolver.resolveTxt(name);
    return txtHasToken(records, token) ? "present" : "absent";
  } catch (error) {
    const code: unknown =
      typeof error === "object" && error !== null
        ? Reflect.get(error, "code")
        : undefined;
    return typeof code === "string" && DEFINITIVE.has(code)
      ? "absent"
      : "transient";
  }
}

/** Every resolver's answer, combined (D3): unanimity or transient. */
export function combine(answers: readonly LookupAnswer[]): LookupAnswer {
  if (answers.length < 2) return "transient";
  if (answers.every((a) => a === "present")) return "present";
  if (answers.every((a) => a === "absent")) return "absent";
  return "transient";
}

/** A lookup through each of `resolvers` (at least two). */
export function createTxtLookup(resolvers: readonly DnsResolver[]): TxtLookup {
  if (resolvers.length < 2) {
    throw new RangeError("domains: at least two resolvers");
  }
  const clients = resolvers.map((resolver) => {
    const client = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES });
    client.setServers([serverOf(resolver)]);
    return client;
  });
  return {
    async lookup(domain, token) {
      const normalised = normaliseDomain(domain);
      if (!normalised.ok || normalised.domain !== domain) return "transient";
      const name = recordName(domain);
      const answers = await Promise.all(
        clients.map((client) => askOne(client, name, token)),
      );
      return combine(answers);
    },
  };
}
