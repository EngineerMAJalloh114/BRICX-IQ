// The domains module (P6-06d, ADR 0086): its controller, service and
// repository. Audit and outbox come through their modules' public APIs
// (CLAUDE.md rule 13); TxRunner and CLOCK are global. The archive cascade
// lives in @bricx/db/domains (common/db/domain-ender.ts), so no module
// imports this one.
import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/public-api.js";
import { OutboxModule } from "../outbox/public-api.js";
import { DomainsController } from "./domains.controller.js";
import { DomainsRepository } from "./domains.repository.js";
import { DomainsService } from "./domains.service.js";

@Module({
  imports: [AuditModule, OutboxModule],
  controllers: [DomainsController],
  providers: [DomainsService, DomainsRepository],
})
export class DomainsModule {}
