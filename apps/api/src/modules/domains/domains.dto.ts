// E-mail domain claims' boundary schemas (P6-06d, ADR 0086): nestjs-zod
// DTOs the global ZodValidationPipe parses requests with (422
// validation_failed) and @ZodResponse serializes responses with. The
// domain is bounded here (DOMAIN_INPUT_MAX) and normalised by the service
// (@bricx/db/domains normaliseDomain: 422 at domain when invalid, 409
// email_domain.not_allowed when reserved or free-mail). recordValue carries the
// claim's token while the claim is open (it is published in DNS; ADR 0086
// records that the idempotency store keeps it); an ended claim answers
// null. Instants are ISO 8601 UTC with milliseconds.
import {
  CLAIM_STATUSES,
  DOMAIN_INPUT_MAX,
  END_REASONS,
} from "@bricx/db/domains";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const typeError = (issue: { readonly input?: unknown }) =>
  issue.input === undefined
    ? "validation:required"
    : "validation:invalid_value";

const objectError = (issue: {
  readonly code?: string;
  readonly input?: unknown;
}) =>
  issue.code === "unrecognized_keys"
    ? "validation:unknown_field"
    : typeError(issue);

const strict = <T extends z.core.$ZodLooseShape>(shape: T) =>
  z.strictObject(shape, { error: objectError });

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const IdSchema = z
  .string({ error: typeError })
  .max(36, { error: "validation:invalid_value" })
  .regex(UUID_V7, { error: "validation:invalid_value" });

export class CreateDomain extends createZodDto(
  strict({
    /** The e-mail domain, as typed (Unicode or punycode; normalised by the server). */
    domain: z
      .string({ error: typeError })
      .min(1, { error: "validation:required" })
      .max(DOMAIN_INPUT_MAX, { error: "validation:too_large" }),
  }),
) {}
export type CreateDomainInput = z.output<typeof CreateDomain.schema>;

export class DomainParams extends createZodDto(strict({ id: IdSchema })) {}

const DomainClaimSchema = strict({
  id: IdSchema,
  /** The normalised domain (lower case, punycode). */
  domain: z.string(),
  status: z.enum(CLAIM_STATUSES),
  endReason: z.enum(END_REASONS).nullable(),
  /** The TXT record's name: _bricx-verification.<domain>. */
  recordName: z.string(),
  /** The TXT record's value while the claim is open; null once it ended. */
  recordValue: z.string().nullable(),
  createdAt: z.string(),
  /** When a pending claim stops being checked. */
  expiresAt: z.string(),
  verifiedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  nextCheckAt: z.string().nullable(),
  /** Definitive failures of scheduled re-checks since the last success. */
  failedChecks: z.number().int(),
});
export type DomainClaimData = z.output<typeof DomainClaimSchema>;

export class DomainClaim extends createZodDto(DomainClaimSchema) {}

const DomainListSchema = strict({ items: z.array(DomainClaimSchema) });
export type DomainListData = z.output<typeof DomainListSchema>;

export class DomainList extends createZodDto(DomainListSchema) {}
