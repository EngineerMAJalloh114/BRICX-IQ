import { describe, expect, it } from "vitest";
import { ConfigError, apiKeys, loadApiConfig } from "../src/api.js";
import { loadClientPublicConfig } from "../src/client-public.js";
import { loadWorkerConfig, workerKeys } from "../src/worker.js";
import { devApiEnv, devClientEnv, devWorkerEnv, without } from "./env.js";

function problemsOf(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems.map((p) => `${p.key}:${p.code}`);
  }
  throw new Error("expected a ConfigError");
}

describe("fail fast with a readable message", () => {
  it("a missing DATABASE_URL throws, naming the key", () => {
    expect(() => loadApiConfig(without(devApiEnv, "DATABASE_URL"))).toThrow(
      /api config is invalid[\s\S]*DATABASE_URL: missing/,
    );
    expect(() =>
      loadWorkerConfig(without(devWorkerEnv, "DATABASE_URL")),
    ).toThrow(/worker config is invalid[\s\S]*DATABASE_URL: missing/);
  });

  it("reports every invalid key at once", () => {
    const env = {
      ...without(devApiEnv, "DATABASE_URL"),
      API_PORT: "0",
      LOG_LEVEL: "loud",
      S3_ENDPOINT: "not a url",
    };
    expect(problemsOf(() => loadApiConfig(env)).sort()).toEqual([
      "API_PORT:too_small",
      "DATABASE_URL:missing",
      "LOG_LEVEL:invalid_value",
      "S3_ENDPOINT:invalid_format",
    ]);
  });

  it("an empty string counts as missing", () => {
    expect(
      problemsOf(() => loadApiConfig({ ...devApiEnv, VALKEY_URL: "" })),
    ).toEqual(["VALKEY_URL:missing"]);
    expect(
      problemsOf(() =>
        loadClientPublicConfig({ ...devClientEnv, EXPO_PUBLIC_API_URL: "" }),
      ),
    ).toEqual(["EXPO_PUBLIC_API_URL:missing"]);
  });

  it("an empty environment reports every required key as missing", () => {
    // P5-02: OPENAPI_EXPOSURE and USERS_LAST_SEEN_THROTTLE_SECONDS are
    // optional (they have defaults), so they are never missing; P5-03:
    // DEVICES_MAX_PER_USER likewise; P5-06: the access-grant cap and window;
    // P6-01: DIRECTORY_DATABASE_URL (set only on the global deployment).
    // P6-02: DIRECTORY_WRITER_DATABASE_URL (unset: create answers 503) and
    // ORGS_MAX_CREATED_PER_USER (unset: 5); CELL_ID is required.
    // P6-05d: TRUST_PROXY (unset: off; production refuses that) and the
    // RATE_LIMIT_* overrides (unset: the defaults). P6-06:
    // INVITATION_MAX_RESENDS (unset: 5).
    const optional = new Set([
      "INVITATION_MAX_RESENDS",
      "TRUST_PROXY",
      "RATE_LIMIT_DEFAULT",
      "RATE_LIMIT_AUTH_ADJACENT",
      "RATE_LIMIT_INVITATION",
      "RATE_LIMIT_UPLOAD",
      "RATE_LIMIT_EXPORT",
      "DIRECTORY_DATABASE_URL",
      "DIRECTORY_WRITER_DATABASE_URL",
      "ORGS_MAX_CREATED_PER_USER",
      "OPENAPI_EXPOSURE",
      "USERS_LAST_SEEN_THROTTLE_SECONDS",
      "DEVICES_MAX_PER_USER",
      "ACCESS_GRANTS_MAX_PER_USER",
      "ACCESS_GRANT_MAX_SECONDS",
    ]);
    expect(problemsOf(() => loadApiConfig({})).sort()).toEqual(
      [...apiKeys]
        .filter((k) => !optional.has(k))
        .map((k) => `${k}:missing`)
        .sort(),
    );
  });
});

describe("only the declared keys are read", () => {
  it("reads nothing but the declared keys and ignores other variables", () => {
    const read: (string | symbol)[] = [];
    const env = new Proxy(
      { ...devApiEnv, UNRELATED: "x", npm_config_foo: "y" },
      {
        get(target, key, receiver) {
          read.push(key);
          return Reflect.get(target, key, receiver) as unknown;
        },
        ownKeys() {
          throw new Error("the loader must not enumerate the environment");
        },
        has() {
          throw new Error("the loader must not probe the environment");
        },
        getOwnPropertyDescriptor() {
          throw new Error("the loader must not probe the environment");
        },
      },
    );
    expect(() => loadApiConfig(env)).not.toThrow();
    expect([...new Set(read)].sort()).toEqual([...apiKeys].sort());
  });

  it("the worker declares the shared keys, the relay URL and the dead-letter threshold (P4-06), the issuer, the worker secret and the revocation TTL (P5-04)", () => {
    expect([...workerKeys].sort()).toEqual(
      [
        ...apiKeys.filter(
          (k) =>
            ![
              "API_PORT",
              "CORS_ORIGINS",
              // P5-02: the API's OpenAPI and throttle keys (KEYCLOAK_ISSUER
              // is shared with the worker since P5-04).
              "OPENAPI_EXPOSURE",
              "USERS_LAST_SEEN_THROTTLE_SECONDS",
              // P5-03: the device cap.
              "DEVICES_MAX_PER_USER",
              // P5-06: the access-grant cap and window.
              "ACCESS_GRANTS_MAX_PER_USER",
              "ACCESS_GRANT_MAX_SECONDS",
              // P6-01: the directory (the worker never reads it).
              "DIRECTORY_DATABASE_URL",
              // P6-02: the directory writer and the create cap (CELL_ID is
              // shared with the worker since P6-06).
              "DIRECTORY_WRITER_DATABASE_URL",
              "ORGS_MAX_CREATED_PER_USER",
              // P6-05d: the trusted proxy and the rate limits.
              "TRUST_PROXY",
              "RATE_LIMIT_DEFAULT",
              "RATE_LIMIT_AUTH_ADJACENT",
              "RATE_LIMIT_INVITATION",
              "RATE_LIMIT_UPLOAD",
              "RATE_LIMIT_EXPORT",
              // P6-06: the resend cap.
              "INVITATION_MAX_RESENDS",
            ].includes(k),
        ),
        "RELAY_DATABASE_URL",
        "OUTBOX_DEAD_LETTER_AFTER",
        "KEYCLOAK_WORKER_CLIENT_SECRET",
        "REVOCATION_TTL_SECONDS",
        // P6-06: the invitation sender.
        "INVITE_LINK_BASE",
        "MAILPIT_URL",
        "EMAIL_FROM",
        // P6-06d: domain verification.
        "DNS_RESOLVERS",
        "DIRECTORY_DOMAIN_DATABASE_URL",
      ].sort(),
    );
  });
});

describe("API_PORT", () => {
  it.each([
    ["1", 1],
    ["4000", 4000],
    ["65535", 65535],
  ])("accepts %s", (value, port) => {
    expect(loadApiConfig({ ...devApiEnv, API_PORT: value }).http.port).toBe(
      port,
    );
  });

  it.each([
    ["0", "too_small"],
    ["65536", "too_big"],
    ["99999", "too_big"],
    ["-1", "invalid_format"],
    ["40.5", "invalid_format"],
    ["4e3", "invalid_format"],
    [" 4000", "invalid_format"],
    ["abc", "invalid_format"],
  ])("rejects %j (%s)", (value, code) => {
    expect(
      problemsOf(() => loadApiConfig({ ...devApiEnv, API_PORT: value })),
    ).toEqual([`API_PORT:${code}`]);
  });
});

describe("CORS_ORIGINS", () => {
  it("parses a comma list of exact origins", () => {
    const config = loadApiConfig({
      ...devApiEnv,
      CORS_ORIGINS: "https://app.bricx.example, http://localhost:8081",
    });
    expect(config.http.corsOrigins).toEqual([
      "https://app.bricx.example",
      "http://localhost:8081",
    ]);
  });

  it.each([
    "https://app.bricx.example/",
    "https://app.bricx.example/path",
    "https://app.bricx.example?x=1",
    "app.bricx.example",
    "ftp://app.bricx.example",
    "https://app.bricx.example,,https://b.example",
    "https://user@app.bricx.example",
    "https://APP.bricx.example",
  ])("rejects %j", (value) => {
    expect(
      problemsOf(() => loadApiConfig({ ...devApiEnv, CORS_ORIGINS: value })),
    ).toEqual(["CORS_ORIGINS:invalid_format"]);
  });
});

describe("returned config", () => {
  it("is typed and frozen", () => {
    const config = loadApiConfig(devApiEnv);
    expect(config.nodeEnv).toBe("development");
    expect(config.logLevel).toBe("debug");
    expect(config.s3).toMatchObject({
      endpoint: "http://127.0.0.1:8333",
      region: "us-east-1",
      bucket: "bricx-dev",
      accessKeyId: "test-access-key-id-1",
    });
    expect(config.otel.endpoint).toBe("http://127.0.0.1:4318");
    expect(config.database.url.reveal()).toBe(devApiEnv.DATABASE_URL);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.http.corsOrigins)).toBe(true);
    expect(Object.isFrozen(config.s3)).toBe(true);
  });

  it("client-public returns its URL", () => {
    expect(loadClientPublicConfig(devClientEnv).apiUrl).toBe(
      "http://127.0.0.1:4000",
    );
  });

  it("rejects a client API URL that is not http(s)", () => {
    expect(
      problemsOf(() =>
        loadClientPublicConfig({
          ...devClientEnv,
          EXPO_PUBLIC_API_URL: "javascript:alert(1)",
        }),
      ),
    ).toEqual(["EXPO_PUBLIC_API_URL:invalid_format"]);
  });

  it("rejects URLs with the wrong scheme for each service", () => {
    expect(
      problemsOf(() =>
        loadApiConfig({
          ...devApiEnv,
          DATABASE_URL: "mysql://u:p@db.example/x",
          VALKEY_URL: "http://cache.example",
        }),
      ).sort(),
    ).toEqual(["DATABASE_URL:invalid_format", "VALKEY_URL:invalid_format"]);
  });
});
