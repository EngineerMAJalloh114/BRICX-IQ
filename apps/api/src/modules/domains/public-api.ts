// The domains module's public API (CLAUDE.md rule 13): the app imports
// from here only. The archive cascade is @bricx/db/domains'
// (common/db/domain-ender.ts).
export { DomainsModule } from "./domains.module.js";
export {
  DOMAINS_CHECK,
  DOMAINS_RELEASE,
  type DomainJob,
} from "./domains.events.js";
