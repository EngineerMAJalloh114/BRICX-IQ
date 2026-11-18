// A domain claim's check and release (P6-06d, ADR 0086; owner rulings D3,
// D4, D5, D8, DW13, DW14; conditions 1-3). Each runs as bricx_app in the
// claim's org, as its author (the context only feeds RLS), and audits as
// `system`. The cell and the directory share no transaction:
// check(claim, scheduled):
// 1. Read the claim (no lock). An ended claim goes to step 3. A pending
//    claim the database clock has expired skips the lookup.
// 2. The TXT lookup through every resolver (resolver.ts), outside any
//    transaction.
// 3. ONE transaction: the (org, domain) lock, the claim re-read FOR UPDATE
//    (condition 2), then the database clock read with clock_timestamp()
//    (architect decision 1): expiry is judged at that instant, before the
//    directory call; a claim still open then completes. A claim that
//    expired while this transaction waited for the lock cannot be ended in
//    it (guard P606E judges an end by transaction_timestamp()), so the
//    step reruns once in a fresh transaction; a second crossing throws.
//    Then:
//    - ended (removed or archived while the lookup ran): a release is
//      queued unless one is already owed (DW14);
//    - a scheduled check whose next_check_at is not reached any more:
//      nothing (another run settled it);
//    - pending, expired (database clock): failed/expired, release owed;
//    - pending, present: directory.claim_domain() INSIDE the transaction:
//      claimed or already_yours -> verified (re-check in 7 days);
//      held_elsewhere -> failed/held_elsewhere (D5, no org named). A
//      crash between the directory and the commit leaves it pending: the
//      next check answers already_yours (DW14);
//    - pending, absent or transient: the next slot (scheduled only);
//    - verified, present: failures cleared, re-check in 7 days;
//    - verified, absent, scheduled: one more failure; at 3 failures with
//      at least 14 days since the first: released/reverification_failed,
//      release owed (D4); else re-check in 7 days;
//    - verified, transient, scheduled: retry in an hour, nothing counted;
//    - a manual check never counts or moves a schedule (DW13).
//    Every end writes one audit event and one domains.release row.
// release(claim): ONE transaction under the same lock: nothing unless a
// release is owed; while any open claim of the org holds the domain the
// release is skipped (condition 3) and the debt cleared; else
// directory.release_domain() (only the org's own row), the debt cleared
// and org.domain.directory_released audited when a row went.
import { type AuditRecorderOptions, recordAuditEvent } from "@bricx/db/audit";
import type { Tx, TxContext } from "@bricx/db/database";
import type { DirectoryDomainWriter } from "@bricx/db/directory";
import {
  type ClaimRow,
  endClaim,
  databaseClockMs,
  lockClaimKey,
  nextPendingCheck,
  openClaimExists,
  readClaim,
  recordCheck,
  setReleasePending,
  verifyClaim,
} from "@bricx/db/domains";
import type { DomainSchedule } from "@bricx/config/domains";
import { insertOutbox } from "@bricx/db/outbox";
import { createUuidV7Generator } from "@bricx/ids/uuid-v7";
import type { LookupAnswer, TxtLookup } from "./resolver.js";

export const DOMAIN_SUBJECT = "org.domain";
export const DOMAINS_RELEASE = "domains.release";

/** A claim to settle: its id, org and author. */
export interface DomainRef {
  readonly id: string;
  readonly orgId: string;
  readonly createdBy: string;
}

export type CheckOutcome =
  | "missing"
  | "skipped"
  | "verified"
  | "rechecked"
  | "failed"
  | "expired"
  | "held_elsewhere"
  | "released"
  | "pending"
  | "release_queued";

export type ReleaseOutcome =
  "missing" | "none" | "skipped_open" | "released" | "not_held";

export interface DomainChecker {
  check(
    claim: DomainRef,
    scheduled: boolean,
    correlationId: string,
  ): Promise<{
    readonly outcome: CheckOutcome;
    readonly answer?: LookupAnswer;
  }>;
  release(claim: DomainRef, correlationId: string): Promise<ReleaseOutcome>;
}

export interface DomainCheckerOptions {
  readonly database: {
    withTx<T>(context: TxContext, fn: (tx: Tx) => Promise<T>): Promise<T>;
  };
  readonly directory: Pick<
    DirectoryDomainWriter,
    "claimDomain" | "releaseDomain"
  >;
  readonly lookup: TxtLookup;
  readonly schedule: DomainSchedule;
  /** The audit's occurred_at and the ids (rule 7). */
  readonly clock: { now(): number };
  readonly ids?: { next(): string } | undefined;
}

const isOpen = (row: ClaimRow): boolean =>
  row.status === "pending" || row.status === "verified";

export function createDomainChecker(
  options: DomainCheckerOptions,
): DomainChecker {
  const { database, directory, lookup, schedule, clock } = options;
  const ids = options.ids ?? createUuidV7Generator({ clock });
  const recorder: AuditRecorderOptions = { clock, ids, actor: "system" };
  const context = (claim: DomainRef): TxContext => ({
    orgId: claim.orgId,
    userId: claim.createdBy,
    projectIds: [],
  });

  async function queueRelease(tx: Tx, row: ClaimRow): Promise<void> {
    await insertOutbox(
      tx,
      DOMAINS_RELEASE,
      { domainId: row.id, createdBy: row.createdBy },
      ids.next(),
    );
  }

  async function end(
    tx: Tx,
    row: ClaimRow,
    status: "failed" | "released",
    reason: "expired" | "held_elsewhere" | "reverification_failed",
    correlationId: string,
  ): Promise<void> {
    const owed = reason !== "held_elsewhere";
    if (
      !(await endClaim(tx, row.id, {
        status,
        endReason: reason,
        releasePending: owed,
        checked: reason !== "expired",
      }))
    ) {
      return;
    }
    await recordAuditEvent(
      tx,
      recorder,
      {
        action: `${DOMAIN_SUBJECT}.${status}`,
        entityType: DOMAIN_SUBJECT,
        entityId: row.id,
        before: { status: row.status, domain: row.domain },
        after: { status, domain: row.domain, reason },
      },
      { correlationId },
    );
    if (owed) await queueRelease(tx, row);
  }

  async function settle(
    tx: Tx,
    row: ClaimRow,
    answer: LookupAnswer | undefined,
    scheduled: boolean,
    correlationId: string,
  ): Promise<CheckOutcome> {
    if (!isOpen(row)) {
      if (row.releasePending) return "skipped";
      await setReleasePending(tx, row.id, true);
      await queueRelease(tx, row);
      return "release_queued";
    }
    const now = row.nowMs;
    if (scheduled && (row.nextCheckAtMs === null || row.nextCheckAtMs > now)) {
      return "skipped";
    }
    if (row.status === "pending") {
      if (row.expiresAtMs <= now) {
        await end(tx, row, "failed", "expired", correlationId);
        return "expired";
      }
      if (answer === "present") {
        const held = await directory.claimDomain(row.domain, row.orgId);
        if (held === "held_elsewhere") {
          await end(tx, row, "failed", "held_elsewhere", correlationId);
          return "held_elsewhere";
        }
        await verifyClaim(tx, row.id, {
          scheduledChecks: row.scheduledChecks + (scheduled ? 1 : 0),
          nextCheckAtMs: now + schedule.recheckEveryMs,
        });
        await recordAuditEvent(
          tx,
          recorder,
          {
            action: `${DOMAIN_SUBJECT}.verified`,
            entityType: DOMAIN_SUBJECT,
            entityId: row.id,
            before: { status: "pending", domain: row.domain },
            after: { status: "verified", domain: row.domain },
          },
          { correlationId },
        );
        return "verified";
      }
      const checks = row.scheduledChecks + (scheduled ? 1 : 0);
      const next = scheduled
        ? Math.max(
            nextPendingCheck(
              row.createdAtMs,
              row.expiresAtMs,
              checks,
              schedule.pendingSlotsMs,
              schedule.pendingEveryMs,
            ),
            Math.min(now + 1_000, row.expiresAtMs),
          )
        : (row.nextCheckAtMs ?? now);
      await recordCheck(tx, row.id, {
        scheduledChecks: checks,
        nextCheckAtMs: next,
        failedChecks: 0,
        firstFailedAtMs: null,
      });
      return "pending";
    }
    // verified
    if (answer === "present") {
      await recordCheck(tx, row.id, {
        scheduledChecks: row.scheduledChecks + (scheduled ? 1 : 0),
        nextCheckAtMs: scheduled
          ? now + schedule.recheckEveryMs
          : (row.nextCheckAtMs ?? now + schedule.recheckEveryMs),
        failedChecks: 0,
        firstFailedAtMs: null,
      });
      return "rechecked";
    }
    if (!scheduled) {
      await recordCheck(tx, row.id, {
        scheduledChecks: row.scheduledChecks,
        nextCheckAtMs: row.nextCheckAtMs ?? now + schedule.recheckEveryMs,
        failedChecks: row.failedChecks,
        firstFailedAtMs: row.firstFailedAtMs,
      });
      return "rechecked";
    }
    if (answer === "absent") {
      const failed = row.failedChecks + 1;
      const first = row.firstFailedAtMs ?? now;
      if (
        failed >= schedule.releaseFailures &&
        now - first >= schedule.releaseSpanMs
      ) {
        await end(tx, row, "released", "reverification_failed", correlationId);
        return "released";
      }
      await recordCheck(tx, row.id, {
        scheduledChecks: row.scheduledChecks + 1,
        nextCheckAtMs: now + schedule.recheckEveryMs,
        failedChecks: failed,
        firstFailedAtMs: first,
      });
      return "failed";
    }
    await recordCheck(tx, row.id, {
      scheduledChecks: row.scheduledChecks + 1,
      nextCheckAtMs: now + schedule.transientRetryMs,
      failedChecks: row.failedChecks,
      firstFailedAtMs: row.firstFailedAtMs,
    });
    return "rechecked";
  }

  return {
    async check(claim, scheduled, correlationId) {
      const first = await database.withTx(context(claim), (tx) =>
        readClaim(tx, claim.id, false),
      );
      if (first === undefined) return { outcome: "missing" };
      const needsLookup =
        isOpen(first) &&
        !(first.status === "pending" && first.expiresAtMs <= first.nowMs) &&
        !(
          scheduled &&
          (first.nextCheckAtMs === null || first.nextCheckAtMs > first.nowMs)
        );
      const answer = needsLookup
        ? await lookup.lookup(first.domain, first.token)
        : undefined;
      // The claim step (decision 1). The clock is read after the lock and
      // the FOR UPDATE re-read, before any directory call: a lock wait
      // that crossed expires_at ends the claim expired; a claim open at
      // that instant completes. Guard P606E judges an end by the
      // transaction's own start, so when the wait crossed expires_at
      // (clock past it, transaction begun before it) this transaction
      // writes nothing and a second one, begun after expires_at, ends it.
      const step = () =>
        database.withTx(context(claim), async (tx) => {
          await lockClaimKey(tx, first.orgId, first.domain);
          const locked = await readClaim(tx, claim.id, true);
          if (locked === undefined) return "missing" as const;
          const row = { ...locked, nowMs: await databaseClockMs(tx) };
          const expired =
            row.status === "pending" && row.expiresAtMs <= row.nowMs;
          if (expired && locked.expiresAtMs > locked.nowMs) {
            return "crossed" as const;
          }
          if (isOpen(row) && answer === undefined && !expired) {
            return "skipped" as const;
          }
          return settle(tx, row, answer, scheduled, correlationId);
        });
      let outcome = await step();
      if (outcome === "crossed") outcome = await step();
      if (outcome === "crossed")
        throw new Error("domain check: clock crossed twice");
      return answer === undefined ? { outcome } : { outcome, answer };
    },

    release(claim, correlationId) {
      return database.withTx(context(claim), async (tx) => {
        const first = await readClaim(tx, claim.id, false);
        if (first === undefined) return "missing";
        await lockClaimKey(tx, first.orgId, first.domain);
        const row = await readClaim(tx, claim.id, true);
        if (row === undefined) return "missing";
        if (isOpen(row) || !row.releasePending) return "none";
        if (await openClaimExists(tx, row.orgId, row.domain)) {
          await setReleasePending(tx, row.id, false);
          return "skipped_open";
        }
        const answer = await directory.releaseDomain(row.domain, row.orgId);
        await setReleasePending(tx, row.id, false);
        if (answer === "released") {
          await recordAuditEvent(
            tx,
            recorder,
            {
              action: `${DOMAIN_SUBJECT}.directory_released`,
              entityType: DOMAIN_SUBJECT,
              entityId: row.id,
              after: {
                status: row.status,
                domain: row.domain,
                reason: row.endReason,
              },
            },
            { correlationId },
          );
        }
        return answer;
      });
    },
  };
}
