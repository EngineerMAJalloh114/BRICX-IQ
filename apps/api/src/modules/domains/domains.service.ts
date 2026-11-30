// E-mail domain claims' service (P6-06d, ADR 0086; owner rulings D1-D10,
// conditions 1-10). Every call runs in one TxRunner transaction in the
// request's org; RLS scopes every row to it.
// - create (org.domain.manage, @Idempotent): the domain normalised by
//   @bricx/db/domains (invalid: 422 at domain; reserved or free-mail: 409
//   email_domain.not_allowed; FREE_MAIL_DOMAINS is the one list, D2). Under the
//   org's claim lock: the org's due pending claims expire first (lazy, the
//   database clock), then the limits (D7): an open claim for the domain
//   409 email_domain.duplicate, 20 verified or 5 pending 409
//   email_domain.limit_reached, 20 claims created in 24 h 429
//   email_domain.claim_quota with Retry-After. The row is pending with a fresh
//   32-byte token, expires 7 days later (D8) and is first checked a minute
//   later (DOMAIN_SCHEDULE). Audited org.domain.claimed (the domain, never
//   the token, condition 5). Nothing reaches the directory: a pending
//   claim of one org never blocks another (DW15).
// - list, get (org.domain.read): open claims and those ended in the last
//   30 days, newest first, at most 100; a claim of another org is 404.
// - check (org.domain.manage): an open, unexpired claim only (else 409
//   request.conflict); 60 s between two manual checks and 30 a day per
//   claim (429 rate_limited with Retry-After). Writes domains.check (202).
// - remove (org.domain.manage): pending or verified -> removed, the
//   release queued (domains.release), audited org.domain.removed; an
//   ended claim is 204 with nothing written.
// The token is answered (recordValue) but never logged or audited.
import { randomBytes } from "node:crypto";
import { DOMAIN_LIMITS, DOMAIN_SCHEDULE } from "@bricx/config/domains";
import type { Tx } from "@bricx/db/database";
import { normaliseDomain } from "@bricx/db/domains";
import {
  type UuidV7Generator,
  createUuidV7Generator,
} from "@bricx/ids/uuid-v7";
import { errorEnvelope } from "@bricx/validation/error-envelope";
import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../common/clock.js";
import { DOMAIN_SUBJECT } from "../../common/db/domain-ender.js";
import { TxRunner } from "../../common/db/tx-runner.js";
import { ApiError, ValidationError } from "../../common/errors/api-error.js";
import { AuditService } from "../audit/public-api.js";
import { OutboxService } from "../outbox/public-api.js";
import {
  type TransactionRunner,
  requireIdentity,
} from "../sessions/public-api.js";
import type {
  CreateDomainInput,
  DomainClaimData,
  DomainListData,
} from "./domains.dto.js";
import {
  DOMAINS_CHECK,
  DOMAINS_RELEASE,
  type DomainJob,
} from "./domains.events.js";
import { DomainsRepository } from "./domains.repository.js";

export type DomainsAudit = Pick<AuditService, "record" | "recordSystem">;
export type DomainsOutbox = Pick<OutboxService, "enqueue">;

/** What the controller calls. */
export type DomainsPort = Pick<
  DomainsService,
  "create" | "list" | "get" | "check" | "remove"
>;

/** A claim token: 32 random bytes, base64url (43 characters). */
export const newToken = (): string => randomBytes(32).toString("base64url");

const invalidDomain = (): ValidationError =>
  new ValidationError({
    ...errorEnvelope("validation_failed"),
    issues: [
      {
        path: ["domain"],
        code: "invalid_value",
        key: "validation:invalid_value",
      },
    ],
  });

/** Whole seconds until `untilMs`, at least 1. */
const secondsUntil = (untilMs: number, nowMs: number): number =>
  Math.max(1, Math.ceil((untilMs - nowMs) / 1000));

@Injectable()
export class DomainsService {
  private readonly ids: UuidV7Generator;

  constructor(
    @Inject(TxRunner) private readonly runner: TransactionRunner,
    @Inject(DomainsRepository) private readonly repository: DomainsRepository,
    @Inject(AuditService) private readonly audit: DomainsAudit,
    @Inject(OutboxService) private readonly outbox: DomainsOutbox,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.ids = createUuidV7Generator({ clock });
  }

  private async release(tx: Tx, job: DomainJob): Promise<void> {
    await this.outbox.enqueue(tx, DOMAINS_RELEASE, job);
  }

  /** The org's due pending claims, ended as expired (the database clock), each audited as system. */
  private async expireDue(tx: Tx, orgId: string): Promise<void> {
    for (const claim of await this.repository.expireDue(tx, orgId)) {
      await this.audit.recordSystem(tx, {
        action: `${DOMAIN_SUBJECT}.failed`,
        entityType: DOMAIN_SUBJECT,
        entityId: claim.id,
        before: { status: "pending", domain: claim.domain },
        after: { status: "failed", domain: claim.domain, reason: "expired" },
      });
      await this.release(tx, {
        domainId: claim.id,
        createdBy: claim.createdBy,
      });
    }
  }

  async create(input: CreateDomainInput): Promise<DomainClaimData> {
    const normalised = normaliseDomain(input.domain);
    if (!normalised.ok) {
      if (normalised.reason === "invalid") throw invalidDomain();
      throw new ApiError("email_domain.not_allowed");
    }
    const { domain } = normalised;
    const { orgId, userId } = requireIdentity();
    return this.runner.run(async (tx) => {
      const nowMs = this.clock.now();
      const now = new Date(nowMs).toISOString();
      await this.repository.lockOrg(tx, orgId);
      await this.expireDue(tx, orgId);
      const since = new Date(nowMs - DOMAIN_LIMITS.claimWindowMs).toISOString();
      const counts = await this.repository.counts(tx, orgId, since);
      if (
        counts.verified >= DOMAIN_LIMITS.maxVerified ||
        counts.pending >= DOMAIN_LIMITS.maxPending
      ) {
        throw new ApiError("email_domain.limit_reached");
      }
      if (counts.created >= DOMAIN_LIMITS.maxClaimsPerWindow) {
        const oldest =
          counts.oldestCreatedAt === null
            ? nowMs
            : Date.parse(counts.oldestCreatedAt);
        throw new ApiError("email_domain.claim_quota", {
          retryAfterSeconds: secondsUntil(
            oldest + DOMAIN_LIMITS.claimWindowMs,
            nowMs,
          ),
        });
      }
      const expiresAtMs = nowMs + DOMAIN_SCHEDULE.pendingTtlMs;
      const claim = await this.repository.insert(tx, {
        id: this.ids.next(),
        orgId,
        domain,
        token: newToken(),
        createdBy: userId,
        now,
        expiresAt: new Date(expiresAtMs).toISOString(),
        nextCheckAt: new Date(
          Math.min(
            nowMs + (DOMAIN_SCHEDULE.pendingSlotsMs[0] ?? 0),
            expiresAtMs,
          ),
        ).toISOString(),
      });
      await this.audit.record(tx, {
        action: `${DOMAIN_SUBJECT}.claimed`,
        entityType: DOMAIN_SUBJECT,
        entityId: claim.data.id,
        after: {
          status: "pending",
          domain: claim.data.domain,
          expiresAt: claim.data.expiresAt,
        },
      });
      return claim.data;
    });
  }

  async list(): Promise<DomainListData> {
    const { orgId } = requireIdentity();
    return this.runner.run(async (tx) => {
      const since = new Date(
        this.clock.now() - DOMAIN_LIMITS.listEndedMs,
      ).toISOString();
      const rows = await this.repository.list(
        tx,
        orgId,
        since,
        DOMAIN_LIMITS.listCap,
      );
      return { items: rows.map((row) => row.data) };
    });
  }

  async get(id: string): Promise<DomainClaimData> {
    const { orgId } = requireIdentity();
    return this.runner.run(async (tx) => {
      const claim = await this.repository.find(tx, orgId, id);
      if (claim === undefined) throw new ApiError("not_found");
      return claim.data;
    });
  }

  async check(id: string): Promise<DomainClaimData> {
    const { orgId } = requireIdentity();
    return this.runner.run(async (tx) => {
      const claim = await this.repository.find(tx, orgId, id, true);
      if (claim === undefined) throw new ApiError("not_found");
      const { status } = claim.data;
      if ((status !== "pending" && status !== "verified") || claim.due) {
        throw new ApiError("request.conflict");
      }
      const nowMs = this.clock.now();
      if (claim.lastManualAt !== null) {
        const ready =
          Date.parse(claim.lastManualAt) + DOMAIN_LIMITS.manualCooldownMs;
        if (nowMs < ready) {
          throw new ApiError("rate_limited", {
            retryAfterSeconds: secondsUntil(ready, nowMs),
          });
        }
      }
      const windowEndMs =
        claim.manualWindowStart === null
          ? nowMs
          : Date.parse(claim.manualWindowStart) + DOMAIN_LIMITS.manualWindowMs;
      const fresh = nowMs >= windowEndMs;
      if (!fresh && claim.manualChecks >= DOMAIN_LIMITS.maxManualPerWindow) {
        throw new ApiError("rate_limited", {
          retryAfterSeconds: secondsUntil(windowEndMs, nowMs),
        });
      }
      const now = new Date(nowMs).toISOString();
      await this.repository.recordManual(tx, id, {
        now,
        manualChecks: fresh ? 1 : claim.manualChecks + 1,
        windowStart:
          fresh || claim.manualWindowStart === null
            ? now
            : claim.manualWindowStart,
      });
      const job: DomainJob = { domainId: id, createdBy: claim.createdBy };
      await this.outbox.enqueue(tx, DOMAINS_CHECK, job);
      return claim.data;
    });
  }

  async remove(id: string): Promise<void> {
    const { orgId } = requireIdentity();
    await this.runner.run(async (tx) => {
      const claim = await this.repository.find(tx, orgId, id, true);
      if (claim === undefined) throw new ApiError("not_found");
      const before = claim.data.status;
      if (before !== "pending" && before !== "verified") return;
      if (!(await this.repository.remove(tx, id))) return;
      await this.audit.record(tx, {
        action: `${DOMAIN_SUBJECT}.removed`,
        entityType: DOMAIN_SUBJECT,
        entityId: id,
        before: { status: before, domain: claim.data.domain },
        after: {
          status: "removed",
          domain: claim.data.domain,
          reason: "removed_by_admin",
        },
      });
      await this.release(tx, { domainId: id, createdBy: claim.createdBy });
    });
  }
}
