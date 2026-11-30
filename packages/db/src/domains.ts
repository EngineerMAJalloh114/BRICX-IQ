// E-mail domain claims (P6-06d, ADR 0086): what the API (the claim routes,
// the organisation archive cascade) and the worker (the checks, the
// re-checks, the releases and their sweep) share, so each rule is written
// once.
// - normaliseDomain(): the one normaliser (owner condition C6, condition
//   4): bounded first, refused characters, UTS 46 to punycode (node:url
//   domainToASCII), lower case, one trailing dot stripped, strict LDH
//   labels (1-63, no leading or trailing hyphen, no "--" at 3-4 but a
//   valid xn-- label), at most 232 characters (the TXT name fits in 253),
//   two labels at least, no numeric last label (no IP literal), no
//   reserved or internal suffix, no free-mail domain (FREE_MAIL_DOMAINS,
//   the one source of truth, D2). Exact domains only: nothing here or
//   anywhere matches a subdomain.
// - recordName(), recordValue(), txtHasToken(): the TXT record and its
//   exact, case-sensitive match against one whole record (its chunks
//   joined), reading at most MAX_TXT_RECORDS records and MAX_TXT_BYTES.
// - nextPendingCheck(): the pending claim's schedule (D8).
// - endOrgDomains(): the archive cascade (every open claim ends with
//   org_archived and awaits its release); domainsDue(): the sweep's
//   cross-org read (app.domains_due(), bricx_relay only).
// Errors carry a code, never a value.
import { domainToASCII, domainToUnicode } from "node:url";
import { sql } from "drizzle-orm";
import { FREE_MAIL_DOMAINS } from "./free-mail-domains.js";
import type { Tx } from "./tx.js";

export { FREE_MAIL_DOMAINS } from "./free-mail-domains.js";

/** Longest input read (an e-mail domain's limit, ADR 0071). */
export const DOMAIN_INPUT_MAX = 253;
/** Longest stored domain: `_bricx-verification.` (20) + 232 + the root fits 253. */
export const DOMAIN_MAX = 232;
/** The label the TXT record lives under. */
export const RECORD_LABEL = "_bricx-verification";
/** The record value's prefix; the token follows. */
export const RECORD_VALUE_PREFIX = "bricx-verification=";
/** TXT records read per answer; the rest is ignored. */
export const MAX_TXT_RECORDS = 50;
/** Bytes of joined TXT text read per answer; the rest is ignored. */
export const MAX_TXT_BYTES = 4096;
/** A claim token: 32 bytes, base64url, 43 characters. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Suffixes that never name a public, delegable domain: special-use and
 * internal names (RFC 6761, RFC 6762, RFC 7686, RFC 8375 and the common
 * private ones). A domain whose last label is one of these is refused.
 */
export const RESERVED_SUFFIXES: readonly string[] = Object.freeze([
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localhost",
  "onion",
  "private",
  "test",
]);

export type DomainRefusal = "invalid" | "reserved" | "free_mail";

export type NormalisedDomain =
  | { readonly ok: true; readonly domain: string }
  | { readonly ok: false; readonly reason: DomainRefusal };

// What may reach domainToASCII: no URL syntax (percent, slash, colon, @,
// brackets, query, fragment), no space, control, wildcard or underscore.
const REFUSED_CHARACTERS = /[\s\p{Cc}%/\\:@[\]?#*_,;!$&'()+=~`^{}|<>"]/u;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC = /^[0-9]+$/;
const FREE_MAIL: ReadonlySet<string> = new Set(FREE_MAIL_DOMAINS);
const RESERVED: ReadonlySet<string> = new Set(RESERVED_SUFFIXES);

const invalid: NormalisedDomain = Object.freeze({
  ok: false,
  reason: "invalid",
});

/** A label is LDH; "--" at 3-4 only as an xn-- label that round-trips (valid punycode). */
function isLabel(label: string): boolean {
  if (!LABEL.test(label)) return false;
  if (label.slice(2, 4) !== "--") return true;
  if (!label.startsWith("xn--")) return false;
  const unicode = domainToUnicode(label);
  return (
    unicode !== "" && unicode !== label && domainToASCII(unicode) === label
  );
}

/**
 * The domain as it is stored and compared, or why it is refused. Never
 * throws; never echoes the input.
 */
export function normaliseDomain(input: unknown): NormalisedDomain {
  if (typeof input !== "string") return invalid;
  if (input.length === 0 || input.length > DOMAIN_INPUT_MAX) return invalid;
  if (REFUSED_CHARACTERS.test(input)) return invalid;
  let ascii = domainToASCII(input);
  if (ascii.endsWith(".")) ascii = ascii.slice(0, -1);
  if (ascii.length === 0 || ascii.length > DOMAIN_MAX) return invalid;
  const labels = ascii.split(".");
  if (labels.length < 2 || !labels.every(isLabel)) return invalid;
  const last = labels[labels.length - 1] ?? "";
  if (NUMERIC.test(last)) return invalid;
  if (RESERVED.has(last)) return { ok: false, reason: "reserved" };
  if (FREE_MAIL.has(ascii)) return { ok: false, reason: "free_mail" };
  return { ok: true, domain: ascii };
}

/** The TXT record's name for a normalised domain. */
export const recordName = (domain: string): string =>
  `${RECORD_LABEL}.${domain}`;

/** The TXT record's value for a token. */
export const recordValue = (token: string): string =>
  `${RECORD_VALUE_PREFIX}${token}`;

/**
 * Whether one whole TXT record (chunks joined) equals the token's value,
 * exactly and case-sensitively, within the first MAX_TXT_RECORDS records
 * and MAX_TXT_BYTES bytes of the answer.
 */
export function txtHasToken(
  records: readonly (readonly string[])[],
  token: string,
): boolean {
  if (!Array.isArray(records) || !TOKEN_PATTERN.test(token)) return false;
  const wanted = recordValue(token);
  let bytes = 0;
  for (const record of records.slice(0, MAX_TXT_RECORDS)) {
    if (!Array.isArray(record)) continue;
    const text = record
      .filter((chunk): chunk is string => typeof chunk === "string")
      .join("");
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > MAX_TXT_BYTES) return false;
    if (text === wanted) return true;
  }
  return false;
}

/**
 * When a pending claim created at `createdAtMs` is next checked after
 * `scheduledChecks` scheduled checks: the slots, then every `everyMs`,
 * never later than `expiresAtMs` (the expiry is itself a due check).
 */
export function nextPendingCheck(
  createdAtMs: number,
  expiresAtMs: number,
  scheduledChecks: number,
  slotsMs: readonly number[],
  everyMs: number,
): number {
  const n = Math.max(0, Math.floor(scheduledChecks));
  const lastSlot = slotsMs[slotsMs.length - 1] ?? 0;
  const offset =
    n < slotsMs.length
      ? (slotsMs[n] ?? 0)
      : lastSlot + (n - slotsMs.length + 1) * everyMs;
  return Math.min(createdAtMs + offset, expiresAtMs);
}

export type DomainsErrorCode =
  "invalid_id" | "invalid_instant" | "invalid_result";

export class DomainsError extends Error {
  readonly code: DomainsErrorCode;

  constructor(code: DomainsErrorCode) {
    super(`domains: ${code}`);
    this.code = code;
  }
}
Object.defineProperty(DomainsError.prototype, "name", {
  value: "DomainsError",
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const checkId = (value: string): string => {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new DomainsError("invalid_id");
  }
  return value;
};
const checkInstant = (value: string): string => {
  if (typeof value !== "string" || !INSTANT.test(value)) {
    throw new DomainsError("invalid_instant");
  }
  return value;
};
const str = (value: unknown): string => {
  if (typeof value !== "string") throw new DomainsError("invalid_result");
  return value;
};

/** An open claim the archive cascade ended. */
export interface EndedClaim {
  readonly id: string;
  readonly domain: string;
  /** The status before the end: pending (now failed) or verified (now released). */
  readonly was: "pending" | "verified";
  readonly createdBy: string;
}

/**
 * Ends every open claim of the transaction's org `orgId` with org_archived
 * at `now`: pending -> failed, verified -> released, each awaiting its
 * directory release (release_pending). The caller audits each and writes
 * one domains.release outbox row per claim.
 */
export async function endOrgDomains(
  tx: Tx,
  input: { readonly orgId: string; readonly now: string },
): Promise<EndedClaim[]> {
  const orgId = checkId(input.orgId);
  const at = checkInstant(input.now);
  const result = await tx.execute(
    sql`UPDATE bricx.org_domains
        SET status = CASE status WHEN 'pending' THEN 'failed' ELSE 'released' END,
            end_reason = 'org_archived', ended_at = ${at}::timestamptz,
            next_check_at = NULL, release_pending = true,
            updated_at = GREATEST(updated_at, ${at}::timestamptz)
        WHERE org_id = ${orgId}::uuid AND status IN ('pending', 'verified')
        RETURNING id::text AS id, domain, created_by::text AS created_by,
          CASE status WHEN 'failed' THEN 'pending' ELSE 'verified' END AS was`,
  );
  return result.rows.map((row) => {
    const was = str(row.was);
    return {
      id: str(row.id),
      domain: str(row.domain),
      was: was === "pending" ? "pending" : "verified",
      createdBy: str(row.created_by),
    };
  });
}

/** What the sweep does next with one claim. */
export interface DueDomain {
  readonly id: string;
  readonly orgId: string;
  readonly createdBy: string;
  readonly kind: "check" | "release";
}

/** The sweep's limit's ceiling (the function caps at 100 too). */
export const MAX_DOMAINS_DUE = 100;

/** Due checks, re-checks and pending releases in every org (bricx_relay only). */
export async function domainsDue(tx: Tx, limit: number): Promise<DueDomain[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DOMAINS_DUE) {
    throw new RangeError("domains limit: out of range");
  }
  const result = await tx.execute(
    sql`SELECT id::text AS id, org_id::text AS org_id,
          created_by::text AS created_by, kind
        FROM app.domains_due(${limit}::integer)`,
  );
  return result.rows.map((row) => {
    const kind = str(row.kind);
    if (kind !== "check" && kind !== "release") {
      throw new DomainsError("invalid_result");
    }
    return {
      id: str(row.id),
      orgId: str(row.org_id),
      createdBy: str(row.created_by),
      kind,
    };
  });
}

// --- One claim, as the worker and the API read and settle it (ADR 0086,
// condition 1). Every statement runs in the caller's withTx() (RLS: the
// claim's org). Instants are the database clock's (`now()`): the guard's
// expiry boundary is the same clock (S13).

export const CLAIM_STATUSES = [
  "pending",
  "verified",
  "failed",
  "removed",
  "released",
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const END_REASONS = [
  "expired",
  "held_elsewhere",
  "org_archived",
  "removed_by_admin",
  "reverification_failed",
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** One claim row, instants in ms since the epoch (null when unset). */
export interface ClaimRow {
  readonly id: string;
  readonly orgId: string;
  readonly domain: string;
  readonly token: string;
  readonly status: ClaimStatus;
  readonly endReason: EndReason | null;
  readonly createdBy: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly nextCheckAtMs: number | null;
  readonly lastCheckedAtMs: number | null;
  readonly scheduledChecks: number;
  readonly failedChecks: number;
  readonly firstFailedAtMs: number | null;
  readonly verifiedAtMs: number | null;
  readonly releasePending: boolean;
  /** The database clock when the row was read. */
  readonly nowMs: number;
}

const STATUS_SET: ReadonlySet<string> = new Set(CLAIM_STATUSES);
const REASON_SET: ReadonlySet<string> = new Set(END_REASONS);
const isStatus = (v: string): v is ClaimStatus => STATUS_SET.has(v);
const isReason = (v: string): v is EndReason => REASON_SET.has(v);

const ms = (value: unknown): number => {
  const n = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new DomainsError("invalid_result");
  return n;
};
const msOrNull = (value: unknown): number | null =>
  value === null ? null : ms(value);
const count = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new DomainsError("invalid_result");
  }
  return value;
};

const epoch = (column: string) =>
  sql`(floor(extract(epoch from ${sql.identifier(column)}) * 1000))::bigint::text`;

const CLAIM_COLUMNS = sql`id::text AS id, org_id::text AS org_id, domain, token,
  status, end_reason, created_by::text AS created_by,
  ${epoch("created_at")} AS created_at, ${epoch("expires_at")} AS expires_at,
  ${epoch("next_check_at")} AS next_check_at,
  ${epoch("last_checked_at")} AS last_checked_at,
  scheduled_checks, failed_checks, ${epoch("first_failed_at")} AS first_failed_at,
  ${epoch("verified_at")} AS verified_at, release_pending,
  (floor(extract(epoch from now()) * 1000))::bigint::text AS now_ms`;

function claimOf(row: Record<string, unknown>): ClaimRow {
  const status = str(row.status);
  const reason = row.end_reason === null ? null : str(row.end_reason);
  if (!isStatus(status) || (reason !== null && !isReason(reason))) {
    throw new DomainsError("invalid_result");
  }
  if (typeof row.release_pending !== "boolean") {
    throw new DomainsError("invalid_result");
  }
  return {
    id: str(row.id),
    orgId: str(row.org_id),
    domain: str(row.domain),
    token: str(row.token),
    status,
    endReason: reason,
    createdBy: str(row.created_by),
    createdAtMs: ms(row.created_at),
    expiresAtMs: ms(row.expires_at),
    nextCheckAtMs: msOrNull(row.next_check_at),
    lastCheckedAtMs: msOrNull(row.last_checked_at),
    scheduledChecks: count(row.scheduled_checks),
    failedChecks: count(row.failed_checks),
    firstFailedAtMs: msOrNull(row.first_failed_at),
    verifiedAtMs: msOrNull(row.verified_at),
    releasePending: row.release_pending,
    nowMs: ms(row.now_ms),
  };
}

/**
 * Serialises every check and release of one org's domain (condition 3):
 * a transaction-scoped advisory lock on (org, domain).
 */
export async function lockClaimKey(
  tx: Tx,
  orgId: string,
  domain: string,
): Promise<void> {
  checkId(orgId);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org_domains:${orgId}:${domain}`}, 0))`,
  );
}

/** The claim `id` as the transaction sees it; FOR UPDATE when `lock` (condition 2). */
export async function readClaim(
  tx: Tx,
  id: string,
  lock: boolean,
): Promise<ClaimRow | undefined> {
  checkId(id);
  const result = await tx.execute(
    lock
      ? sql`SELECT ${CLAIM_COLUMNS} FROM bricx.org_domains WHERE id = ${id}::uuid FOR UPDATE`
      : sql`SELECT ${CLAIM_COLUMNS} FROM bricx.org_domains WHERE id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : claimOf(row);
}

/**
 * The database clock now, in ms: clock_timestamp(), not the transaction's
 * now(). The worker reads it after the (org, domain) lock and the FOR
 * UPDATE re-read, so a lock wait that crosses expires_at ends the claim
 * expired before claim_domain() runs (ADR 0086, architect decision 1).
 */
export async function databaseClockMs(tx: Tx): Promise<number> {
  const result = await tx.execute(
    sql`SELECT (floor(extract(epoch from clock_timestamp()) * 1000))::bigint::text AS now_ms`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new DomainsError("invalid_result");
  return ms(row.now_ms);
}

/** Whether `orgId` holds an open (pending or verified) claim for `domain`. */
export async function openClaimExists(
  tx: Tx,
  orgId: string,
  domain: string,
): Promise<boolean> {
  checkId(orgId);
  const result = await tx.execute(
    sql`SELECT 1 FROM bricx.org_domains
        WHERE org_id = ${orgId}::uuid AND domain = ${domain}
          AND status IN ('pending', 'verified')
        LIMIT 1`,
  );
  return result.rows.length > 0;
}

const instant = (valueMs: number): string => {
  if (!Number.isSafeInteger(valueMs) || valueMs < 0) {
    throw new DomainsError("invalid_instant");
  }
  return new Date(valueMs).toISOString();
};

/** A check's bookkeeping on an open claim; the status is unchanged. */
export async function recordCheck(
  tx: Tx,
  id: string,
  input: {
    readonly scheduledChecks: number;
    readonly nextCheckAtMs: number;
    readonly failedChecks: number;
    readonly firstFailedAtMs: number | null;
  },
): Promise<void> {
  checkId(id);
  const first =
    input.firstFailedAtMs === null ? null : instant(input.firstFailedAtMs);
  await tx.execute(
    sql`UPDATE bricx.org_domains
        SET last_checked_at = now(), updated_at = GREATEST(updated_at, now()),
            scheduled_checks = ${input.scheduledChecks},
            next_check_at = ${instant(input.nextCheckAtMs)}::timestamptz,
            failed_checks = ${input.failedChecks},
            first_failed_at = ${first}::timestamptz
        WHERE id = ${id}::uuid AND status IN ('pending', 'verified')`,
  );
}

/** pending -> verified: the directory holds the domain for the org. */
export async function verifyClaim(
  tx: Tx,
  id: string,
  input: { readonly scheduledChecks: number; readonly nextCheckAtMs: number },
): Promise<void> {
  checkId(id);
  await tx.execute(
    sql`UPDATE bricx.org_domains
        SET status = 'verified', verified_at = now(), last_checked_at = now(),
            updated_at = GREATEST(updated_at, now()),
            scheduled_checks = ${input.scheduledChecks},
            next_check_at = ${instant(input.nextCheckAtMs)}::timestamptz,
            failed_checks = 0, first_failed_at = NULL
        WHERE id = ${id}::uuid AND status = 'pending'`,
  );
}

/**
 * Ends an open claim: pending -> failed (expired, held_elsewhere) or
 * removed; verified -> removed or released. `releasePending` marks a
 * directory release the worker still owes.
 */
export async function endClaim(
  tx: Tx,
  id: string,
  input: {
    readonly status: "failed" | "removed" | "released";
    readonly endReason: EndReason;
    readonly releasePending: boolean;
    readonly checked: boolean;
  },
): Promise<boolean> {
  checkId(id);
  const result = await tx.execute(
    sql`UPDATE bricx.org_domains
        SET status = ${input.status}, end_reason = ${input.endReason},
            ended_at = GREATEST(created_at, now()), next_check_at = NULL,
            release_pending = ${input.releasePending},
            last_checked_at = CASE WHEN ${input.checked} THEN now() ELSE last_checked_at END,
            updated_at = GREATEST(updated_at, now())
        WHERE id = ${id}::uuid AND status IN ('pending', 'verified')
        RETURNING id`,
  );
  return result.rows.length > 0;
}

/** Sets an ended claim's release_pending (a release owed, or settled). */
export async function setReleasePending(
  tx: Tx,
  id: string,
  value: boolean,
): Promise<void> {
  checkId(id);
  await tx.execute(
    sql`UPDATE bricx.org_domains
        SET release_pending = ${value}, updated_at = GREATEST(updated_at, now())
        WHERE id = ${id}::uuid AND status NOT IN ('pending', 'verified')`,
  );
}
