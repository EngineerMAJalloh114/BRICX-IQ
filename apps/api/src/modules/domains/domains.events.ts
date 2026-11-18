// E-mail domain claims' outbox events (P6-06d, ADR 0086; CLAUDE.md rule
// 5), registered in @bricx/db/outbox on queue `domains`:
// - domains.check {domainId, createdBy}: a manual check an administrator
//   asked for (POST /v1/domains/:id/check, 202). A manual check never
//   adds a failure (DW13). Scheduled checks are the worker's sweep.
// - domains.release {domainId, createdBy}: an ended claim's directory
//   release (a removal; the archive cascade writes it too, with
//   common/db/domain-ender.ts's spelling). The worker skips it while any
//   open claim of the org holds the domain (condition 3).
// createdBy is the claim's author: the worker's transaction runs as them.
// Ids only: never the domain or the token.
export { DOMAINS_RELEASE } from "../../common/db/domain-ender.js";
export const DOMAINS_CHECK = "domains.check";

export interface DomainJob {
  readonly domainId: string;
  readonly createdBy: string;
}
