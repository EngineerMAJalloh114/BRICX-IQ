// E-mail domain claims' routes (P6-06d, ADR 0086), under /v1/domains,
// every one in the auth_adjacent rate-limit class (D7):
//   POST   /            @Idempotent() claim a domain (201)   org.domain.manage
//   GET    /            the org's claims                     org.domain.read
//   GET    /:id         one claim (another org's: 404)       org.domain.read
//   POST   /:id/check   a manual check (202)                 org.domain.manage
//   DELETE /:id         remove a claim (204)                 org.domain.manage
// org.domain.manage is an MFA administrator key (D6, ADR 0081). The
// handlers only parse and delegate.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
} from "@nestjs/common";
import { ZodResponse } from "nestjs-zod";
import { Can } from "../../common/auth/can.decorator.js";
import { Idempotent } from "../../common/idempotency/decorator.js";
import { RateLimit } from "../../common/rate-limit/rate-limit.decorator.js";
import {
  CreateDomain,
  DomainClaim,
  DomainList,
  DomainParams,
} from "./domains.dto.js";
import { DomainsService, type DomainsPort } from "./domains.service.js";

@Controller({ path: "domains", version: "1" })
@RateLimit("auth_adjacent")
export class DomainsController {
  constructor(@Inject(DomainsService) private readonly service: DomainsPort) {}

  @Post()
  @Can("org.domain.manage")
  @Idempotent()
  @ZodResponse({ status: 201, type: DomainClaim })
  create(@Body() body: CreateDomain) {
    return this.service.create(body);
  }

  @Get()
  @Can("org.domain.read")
  @ZodResponse({ status: 200, type: DomainList })
  list() {
    return this.service.list();
  }

  @Get(":id")
  @Can("org.domain.read")
  @ZodResponse({ status: 200, type: DomainClaim })
  get(@Param() params: DomainParams) {
    return this.service.get(params.id);
  }

  @Post(":id/check")
  @Can("org.domain.manage")
  @HttpCode(202)
  @ZodResponse({ status: 202, type: DomainClaim })
  check(@Param() params: DomainParams) {
    return this.service.check(params.id);
  }

  @Delete(":id")
  @Can("org.domain.manage")
  @HttpCode(204)
  async remove(@Param() params: DomainParams): Promise<void> {
    await this.service.remove(params.id);
  }
}
