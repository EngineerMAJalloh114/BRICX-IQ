// The e-mail domain cascade's one entry point (P6-06d, ADR 0086): an
// organisation's archive ends every open domain claim in its own
// transaction through @bricx/db/domains' endOrgDomains (pending -> failed,
// verified -> released, end reason org_archived, each awaiting its
// directory release), records one audit event per claim and writes one
// domains.release outbox row per claim. The organisations module provides
// it under this token, so it never imports the domains module (CLAUDE.md
// rule 13, no cycle).
import type { endOrgDomains } from "@bricx/db/domains";

export type DomainEnder = typeof endOrgDomains;
export const DOMAIN_ENDER = Symbol("DOMAIN_ENDER");

/** The domains module's audit subject, spelled once for the cascade. */
export const DOMAIN_SUBJECT = "org.domain";
/** The domains module's release topic, spelled once for the cascade. */
export const DOMAINS_RELEASE = "domains.release";
