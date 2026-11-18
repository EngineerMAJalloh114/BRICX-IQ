// The membership sweeper's cross-org reads (P6-06b, ADR 0084; P6-06c,
// ADR 0085: app.ownership_transfers_due(limit) for the same sweep):
// app.memberships_due(limit) and app.memberships_expiring(days, limit),
// SECURITY DEFINER functions only bricx_relay may execute, through the
// relay's transaction (kind, id, org and user only). bricx_app sees one
// org per transaction, so the sweeper finds the rows of every org here
// and settles each in its own bricx_app transaction (expiry.ts).
// withRelayTx() is allowed here as in apps/worker/src/access/ and
// apps/worker/src/invitations/ (Semgrep bricx-relay-tx-outside-relay
// excludes this folder; ADR 0084 records the fifth use of ADR 0056's
// exception). It writes nothing.
import type { RelayDatabase } from "@bricx/db/database";
import { type DueDomain, MAX_DOMAINS_DUE, domainsDue } from "@bricx/db/domains";
import {
  type DueTransfer,
  MAX_DUE_TRANSFERS,
  ownershipTransfersDue,
} from "@bricx/db/ownership";
import {
  type DueMembership,
  MAX_MEMBERSHIPS_DUE,
  membershipsDue,
  membershipsExpiring,
} from "@bricx/db/memberships";

export interface DueMembershipReader {
  /** Up to `limit` open memberships past expires_at with no expired_at. */
  due(limit: number): Promise<DueMembership[]>;
  /** Up to `limit` open memberships ending within 7 days with no notice yet. */
  expiring(limit: number): Promise<DueMembership[]>;
}

const check = (limit: number): boolean =>
  Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_MEMBERSHIPS_DUE;

export function dueMembershipReader(
  database: Pick<RelayDatabase, "withRelayTx">,
): DueMembershipReader {
  const refuse = () =>
    Promise.reject(new RangeError("memberships limit: out of range"));
  return {
    due: (limit) =>
      check(limit)
        ? database.withRelayTx((tx) => membershipsDue(tx, limit))
        : refuse(),
    expiring: (limit) =>
      check(limit)
        ? database.withRelayTx((tx) => membershipsExpiring(tx, limit))
        : refuse(),
  };
}

/** The sweep's read of due ownership transfers (P6-06c, ADR 0085). */
export interface DueOwnershipReader {
  /** Up to `limit` pending transfers past expires_at, every org. */
  due(limit: number): Promise<DueTransfer[]>;
}

export function dueOwnershipReader(
  database: Pick<RelayDatabase, "withRelayTx">,
): DueOwnershipReader {
  return {
    due: (limit) =>
      Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_DUE_TRANSFERS
        ? database.withRelayTx((tx) => ownershipTransfersDue(tx, limit))
        : Promise.reject(new RangeError("ownership limit: out of range")),
  };
}

/**
 * The domains sweep's read (P6-06d, ADR 0086, condition 1):
 * app.domains_due(limit), due checks, due re-checks and owed releases of
 * every org (ids and the kind only). Here, as the ownership read is,
 * because withRelayTx() stays in the folders Semgrep allows.
 */
export interface DueDomainReader {
  due(limit: number): Promise<DueDomain[]>;
}

export function dueDomainReader(
  database: Pick<RelayDatabase, "withRelayTx">,
): DueDomainReader {
  return {
    due: (limit) =>
      Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_DOMAINS_DUE
        ? database.withRelayTx((tx) => domainsDue(tx, limit))
        : Promise.reject(new RangeError("domains limit: out of range")),
  };
}
