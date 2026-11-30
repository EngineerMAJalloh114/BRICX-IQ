// E-mail domain claims' statements (P6-06d, ADR 0086), all in the
// caller's TxRunner transaction (withTx: RLS scopes every row to the
// request's org). The guard trigger (org_domains_guard, P606E) is the
// backstop for the service's checks; the one open claim per org and
// domain is the partial unique index org_domains_open (23505 -> 409
// email_domain.duplicate). A pending claim's expiry is the database clock's
// (expires_at <= now(), the guard's boundary, S13).
import { type Tx, sqlstateOf } from "@bricx/db/database";
import {
  CLAIM_STATUSES,
  type ClaimStatus,
  END_REASONS,
  type EndReason,
  recordName,
  recordValue,
} from "@bricx/db/domains";
import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { ApiError } from "../../common/errors/api-error.js";
import type { DomainClaimData } from "./domains.dto.js";

const UNIQUE_VIOLATION = "23505";
const DOMAINS_GUARD_VIOLATION = "P606E";

type Raw = Record<string, unknown>;

const str = (v: unknown): string => {
  if (typeof v !== "string") throw new TypeError("domains: invalid row");
  return v;
};
const strOrNull = (v: unknown): string | null => (v === null ? null : str(v));
const int = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) {
    throw new TypeError("domains: invalid row");
  }
  return n;
};

const STATUSES: ReadonlySet<string> = new Set(CLAIM_STATUSES);
const REASONS: ReadonlySet<string> = new Set(END_REASONS);
const isStatus = (v: string): v is ClaimStatus => STATUSES.has(v);
const isReason = (v: string): v is EndReason => REASONS.has(v);

/** A claim as the service reads it: the answer plus what the checks need. */
export interface ClaimRecord {
  readonly data: DomainClaimData;
  readonly createdBy: string;
  /** Whether the database clock has reached expires_at. */
  readonly due: boolean;
  readonly manualChecks: number;
  readonly manualWindowStart: string | null;
  readonly lastManualAt: string | null;
}

function recordOf(row: Raw): ClaimRecord {
  const status = str(row.status);
  const reason = strOrNull(row.end_reason);
  if (!isStatus(status) || (reason !== null && !isReason(reason))) {
    throw new TypeError("domains: invalid row");
  }
  const domain = str(row.domain);
  const open = status === "pending" || status === "verified";
  if (typeof row.due !== "boolean") throw new TypeError("domains: invalid row");
  return {
    data: {
      id: str(row.id),
      domain,
      status,
      endReason: reason,
      recordName: recordName(domain),
      recordValue: open ? recordValue(str(row.token)) : null,
      createdAt: str(row.created_at),
      expiresAt: str(row.expires_at),
      verifiedAt: strOrNull(row.verified_at),
      endedAt: strOrNull(row.ended_at),
      lastCheckedAt: strOrNull(row.last_checked_at),
      nextCheckAt: strOrNull(row.next_check_at),
      failedChecks: int(row.failed_checks),
    },
    createdBy: str(row.created_by),
    due: row.due,
    manualChecks: int(row.manual_checks),
    manualWindowStart: strOrNull(row.manual_window_start),
    lastManualAt: strOrNull(row.last_manual_at),
  };
}

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const COLUMNS = sql`id::text AS id, domain, token, status, end_reason,
  created_by::text AS created_by,
  ${iso("created_at")} AS created_at, ${iso("expires_at")} AS expires_at,
  ${iso("verified_at")} AS verified_at, ${iso("ended_at")} AS ended_at,
  ${iso("last_checked_at")} AS last_checked_at,
  ${iso("next_check_at")} AS next_check_at, failed_checks, manual_checks,
  ${iso("manual_window_start")} AS manual_window_start,
  ${iso("last_manual_at")} AS last_manual_at,
  (status = 'pending' AND expires_at <= now()) AS due`;

function refuse(error: unknown): never {
  const state = sqlstateOf(error);
  if (state === UNIQUE_VIOLATION) throw new ApiError("email_domain.duplicate");
  if (state === DOMAINS_GUARD_VIOLATION) throw new ApiError("request.conflict");
  throw error;
}

/** The org's claim counts the limits read (D7). */
export interface ClaimCounts {
  readonly verified: number;
  /** Pending claims the database clock has not expired. */
  readonly pending: number;
  /** Claims created after `since` (the window's start), every status. */
  readonly created: number;
  /** The oldest of those, when there is one. */
  readonly oldestCreatedAt: string | null;
}

/** A claim the lazy expiry ended. */
export interface ExpiredClaim {
  readonly id: string;
  readonly domain: string;
  readonly createdBy: string;
}

@Injectable()
export class DomainsRepository {
  /** Serialises the org's claim creations (the limits, D7). */
  async lockOrg(tx: Tx, orgId: string): Promise<void> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org_domains:${orgId}`}, 0))`,
    );
  }

  /**
   * Ends every pending claim of the org whose expires_at the database
   * clock has reached (failed, expired), each awaiting its release.
   */
  async expireDue(tx: Tx, orgId: string): Promise<ExpiredClaim[]> {
    const result = await tx.execute(
      sql`UPDATE bricx.org_domains
          SET status = 'failed', end_reason = 'expired',
              ended_at = GREATEST(created_at, now()), next_check_at = NULL,
              release_pending = true, updated_at = GREATEST(updated_at, now())
          WHERE org_id = ${orgId}::uuid AND status = 'pending'
            AND expires_at <= now()
          RETURNING id::text AS id, domain, created_by::text AS created_by`,
    );
    return result.rows.map((row) => ({
      id: str(row.id),
      domain: str(row.domain),
      createdBy: str(row.created_by),
    }));
  }

  async counts(tx: Tx, orgId: string, since: string): Promise<ClaimCounts> {
    const result = await tx.execute(
      sql`SELECT
            count(*) FILTER (WHERE status = 'verified') AS verified,
            count(*) FILTER (WHERE status = 'pending' AND expires_at > now()) AS pending,
            count(*) FILTER (WHERE created_at > ${since}::timestamptz) AS created,
            to_char(min(created_at) FILTER (WHERE created_at > ${since}::timestamptz)
              AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest
          FROM bricx.org_domains WHERE org_id = ${orgId}::uuid`,
    );
    const row = result.rows[0] ?? {};
    return {
      verified: int(row.verified),
      pending: int(row.pending),
      created: int(row.created),
      oldestCreatedAt: strOrNull(row.oldest ?? null),
    };
  }

  async insert(
    tx: Tx,
    input: {
      readonly id: string;
      readonly orgId: string;
      readonly domain: string;
      readonly token: string;
      readonly createdBy: string;
      readonly now: string;
      readonly expiresAt: string;
      readonly nextCheckAt: string;
    },
  ): Promise<ClaimRecord> {
    try {
      const result = await tx.execute(
        sql`INSERT INTO bricx.org_domains (id, org_id, domain, token, status,
              created_by, created_at, updated_at, expires_at, next_check_at)
            VALUES (${input.id}::uuid, ${input.orgId}::uuid, ${input.domain},
              ${input.token}, 'pending', ${input.createdBy}::uuid,
              ${input.now}::timestamptz, ${input.now}::timestamptz,
              ${input.expiresAt}::timestamptz, ${input.nextCheckAt}::timestamptz)
            RETURNING ${COLUMNS}`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new TypeError("domains: no row");
      return recordOf(row);
    } catch (error) {
      refuse(error);
    }
  }

  /** Open claims and claims ended at or after `endedSince`, newest first, at most `cap`. */
  async list(
    tx: Tx,
    orgId: string,
    endedSince: string,
    cap: number,
  ): Promise<ClaimRecord[]> {
    const result = await tx.execute(
      sql`SELECT ${COLUMNS} FROM bricx.org_domains
          WHERE org_id = ${orgId}::uuid
            AND (status IN ('pending', 'verified')
                 OR ended_at >= ${endedSince}::timestamptz)
          ORDER BY id DESC LIMIT ${cap}`,
    );
    return result.rows.map(recordOf);
  }

  /** The claim `id` of the org; FOR UPDATE when `lock`. */
  async find(
    tx: Tx,
    orgId: string,
    id: string,
    lock = false,
  ): Promise<ClaimRecord | undefined> {
    const result = await tx.execute(
      lock
        ? sql`SELECT ${COLUMNS} FROM bricx.org_domains
              WHERE org_id = ${orgId}::uuid AND id = ${id}::uuid FOR UPDATE`
        : sql`SELECT ${COLUMNS} FROM bricx.org_domains
              WHERE org_id = ${orgId}::uuid AND id = ${id}::uuid`,
    );
    const row = result.rows[0];
    return row === undefined ? undefined : recordOf(row);
  }

  /** A manual check asked at `now`: the cooldown and the window's count. */
  async recordManual(
    tx: Tx,
    id: string,
    input: {
      readonly now: string;
      readonly manualChecks: number;
      readonly windowStart: string;
    },
  ): Promise<void> {
    try {
      await tx.execute(
        sql`UPDATE bricx.org_domains
            SET manual_checks = ${input.manualChecks},
                manual_window_start = ${input.windowStart}::timestamptz,
                last_manual_at = ${input.now}::timestamptz,
                updated_at = GREATEST(updated_at, ${input.now}::timestamptz)
            WHERE id = ${id}::uuid AND status IN ('pending', 'verified')`,
      );
    } catch (error) {
      refuse(error);
    }
  }

  /** An administrator's removal: pending or verified -> removed, release owed. */
  async remove(tx: Tx, id: string): Promise<boolean> {
    try {
      const result = await tx.execute(
        sql`UPDATE bricx.org_domains
            SET status = 'removed', end_reason = 'removed_by_admin',
                ended_at = GREATEST(created_at, now()), next_check_at = NULL,
                release_pending = true, updated_at = GREATEST(updated_at, now())
            WHERE id = ${id}::uuid AND status IN ('pending', 'verified')
            RETURNING id`,
      );
      return result.rows.length > 0;
    } catch (error) {
      refuse(error);
    }
  }
}
