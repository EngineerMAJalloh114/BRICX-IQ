// Server keys shared by api and worker (P2-03, ADR 0039), the production
// guards, and the Secret wrapping. Never imported by client-public.ts.
import { z } from "zod";
import { type ConfigProblem, httpUrl } from "./load.js";
import { Secret } from "./secret.js";

export const serverShape = {
  NODE_ENV: z.enum(["development", "test", "production"]),
  LOG_LEVEL: z.enum([
    "fatal",
    "error",
    "warn",
    "info",
    "debug",
    "trace",
    "silent",
  ]),
  // The application role, bricx_app (ADR 0035). Migrations (bricx_owner)
  // use MIGRATION_DATABASE_URL, read only by @bricx/config/migrate (P4-02).
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }),
  S3_ENDPOINT: httpUrl(),
  S3_REGION: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/),
  S3_BUCKET: z
    .string()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/),
  S3_ACCESS_KEY_ID: z.string().min(16).max(128),
  S3_SECRET_ACCESS_KEY: z.string().min(16).max(256),
  OTEL_EXPORTER_OTLP_ENDPOINT: httpUrl(),
};

/**
 * A Keycloak realm URL (P5-02, ADR 0062; P5-04 reads it in the worker too):
 * http(s), no credentials, query or fragment, the path /realms/<name> with
 * no trailing slash, at most 255 characters.
 */
export function isIssuer(value: string): boolean {
  if (value.length > 255 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    /^\/realms\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname) &&
    value === `${url.origin}${url.pathname}`
  );
}

/**
 * A cell id (P6-02, ADR 0072; directory.cells' id shape), shared by the
 * API (the organisations it creates) and the worker (the invitation
 * token's prefix, P6-06).
 */
export const cellId = () =>
  z
    .string()
    .max(32)
    .regex(/^[a-z]{2}(-[a-z]+)+-[0-9]+$/);

export const keycloakIssuer = () =>
  z.string().refine(isIssuer, { error: "", abort: true });

/** Production: the issuer is https on a remote host (never a local JWKS). */
export function issuerProblems(
  raw: Readonly<Record<string, unknown>>,
): ConfigProblem[] {
  const issuer = raw.KEYCLOAK_ISSUER;
  if (
    raw.NODE_ENV !== "production" ||
    typeof issuer !== "string" ||
    !URL.canParse(issuer)
  ) {
    return [];
  }
  const url = new URL(issuer);
  if (url.protocol !== "https:") {
    return [{ key: "KEYCLOAK_ISSUER", code: "https_required_in_production" }];
  }
  if (isLocalHost(url.hostname)) {
    return [{ key: "KEYCLOAK_ISSUER", code: "local_host_in_production" }];
  }
  return [];
}

export type ServerKey = keyof typeof serverShape;
export const serverKeys = Object.keys(serverShape) as ServerKey[];

/** Hosts a production database must never point at. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * URL keys whose host must not be local in production. Not
 * OTEL_EXPORTER_OTLP_ENDPOINT: a local collector sidecar is legitimate.
 */
const remoteOnlyKeys = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "RELAY_DATABASE_URL",
  "DIRECTORY_DATABASE_URL",
  "DIRECTORY_MIGRATION_DATABASE_URL",
  "DIRECTORY_WRITER_DATABASE_URL",
  "DIRECTORY_DOMAIN_DATABASE_URL",
  "VALKEY_URL",
  "S3_ENDPOINT",
] as const;

/**
 * Production-only rules, on the raw values: no "dev-only" placeholder and
 * no "bricx-dev" dev value (the dev bucket and S3 key id) in any declared
 * key, and no local host in DATABASE_URL, MIGRATION_DATABASE_URL (P4-02),
 * RELAY_DATABASE_URL (P4-06), VALKEY_URL or S3_ENDPOINT.
 * Nothing in development or test. Returns key + code only.
 */
export function productionProblems(
  raw: Readonly<Record<string, unknown>>,
): ConfigProblem[] {
  if (raw.NODE_ENV !== "production") return [];
  const problems: ConfigProblem[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    const lower = value.toLowerCase();
    if (lower.includes("dev-only")) {
      problems.push({ key, code: "dev_only_value_in_production" });
    }
    if (lower.includes("bricx-dev")) {
      problems.push({ key, code: "bricx_dev_value_in_production" });
    }
  }
  for (const key of remoteOnlyKeys) {
    const value = raw[key];
    if (
      typeof value === "string" &&
      URL.canParse(value) &&
      isLocalHost(new URL(value).hostname)
    ) {
      problems.push({ key, code: "local_host_in_production" });
    }
  }
  return problems;
}

/** The typed, secret-wrapped server config. */
export function serverConfig(
  parsed: z.output<z.ZodObject<typeof serverShape>>,
) {
  return {
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    database: { url: new Secret(parsed.DATABASE_URL) },
    valkey: { url: new Secret(parsed.VALKEY_URL) },
    s3: {
      endpoint: parsed.S3_ENDPOINT,
      region: parsed.S3_REGION,
      bucket: parsed.S3_BUCKET,
      accessKeyId: parsed.S3_ACCESS_KEY_ID,
      secretAccessKey: new Secret(parsed.S3_SECRET_ACCESS_KEY),
    },
    otel: { endpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT },
  };
}
