// Boots the worker after its config is valid (P4-06, ADR 0056):
// 0. The adapter registry (P6-04, ADR 0074, D11), from code, for the
//    validated config's nodeEnv (owner condition C2), before any
//    connection: a broken one is adapter_registry with the registry's
//    code and the adapter's index, never a value. options.adapters
//    replaces defaultAdapters() in tests only; no env or config key
//    reaches it.
// 1. Valkey: connect, and refuse to start unless maxmemory-policy is
//    noeviction (condition 4): an evicting Valkey can drop queued jobs the
//    outbox already marked published.
// 2. Postgres as bricx_relay (RELAY_DATABASE_URL): reachable, and the role
//    is bricx_relay (withRelayTx() checks it on every batch too).
// 3. Keycloak (P5-04, owner condition 3): the bricx-worker service
//    account's token, refused without it (keycloak_unavailable).
// 4. Postgres as bricx_app (DATABASE_URL; P5-06, ADR 0067): the expiry
//    consumer's pool, org-scoped by withTx() on every statement; reachable
//    (app_database_unavailable otherwise).
// 5. Start the relay, the sessions.revoked consumer, the users.mfa_check
//    consumer (P5-05, ADR 0066) and the access_grants.expire consumer with
//    its 5-minute sweep (P5-06), and the invitations consumer with its
//    1-minute sweep (P6-06, ADR 0077), and (P6-06d, ADR 0086) the domains
//    consumer with its 1-minute sweep when DNS_RESOLVERS and
//    DIRECTORY_DOMAIN_DATABASE_URL are set (the directory_domain_writer
//    handle is pinged at boot: directory_domain_unavailable);
//    SIGTERM/SIGINT stop them after the
//    work in flight, close the queues and connections, and exit 0.
// The e-mail adapter (P6-06, D5): the Mailpit one when MAILPIT_URL is set
// (the config refuses it in production and the registry refuses a Null
// adapter there), else the first e-mail adapter of the registered list
// (the Null one outside production; none in production until P12's SES,
// so invitation sends retry: ADR 0077 launch blocker).
// A boot failure logs worker.boot_failed with a code (never a driver
// message: those can carry hosts) and exits 1. Logs are written
// synchronously so the last line survives process.exit.
import {
  AdapterRegistryError,
  buildRegistry,
  defaultAdapters,
} from "@bricx/adapters/registry";
import { createMailpitEmail } from "@bricx/adapters/email";
import type { AdapterDescriptor, EmailAdapter } from "@bricx/adapters/types";
import type { WorkerConfig } from "@bricx/config/worker";
import {
  type Database,
  RelayRoleError,
  type RelayDatabase,
  openDatabase,
  openRelayDatabase,
} from "@bricx/db/database";
import { DOMAIN_SCHEDULE } from "@bricx/config/domains";
import {
  type DirectoryDomainWriter,
  openDirectoryDomainWriter,
} from "@bricx/db/directory";
import { createUuidV7Generator } from "@bricx/ids/uuid-v7";
import type { Redis } from "ioredis";
import type { DestinationStream } from "pino";
import {
  SWEEP_EVERY_MS,
  createAccessConsumer,
  scheduleSweep,
} from "../access/consumer.js";
import { dueReader } from "../access/due.js";
import { createAccessExpirer } from "../access/expiry.js";
import { createInvitationActivator } from "../invitations/activate.js";
import { createInvitationBatchProcessor } from "../invitations/bulk.js";
import {
  INVITATIONS_SWEEP_EVERY_MS,
  createInvitationConsumer,
  scheduleInvitationSweep,
} from "../invitations/consumer.js";
import { dueInvitationReader, staleBatchReader } from "../invitations/due.js";
import { createInvitationExpirer } from "../invitations/expiry.js";
import { createInvitationSender } from "../invitations/send.js";
import {
  MEMBERSHIPS_SWEEP_EVERY_MS,
  createMembershipConsumer,
  scheduleMembershipSweep,
} from "../memberships/consumer.js";
import {
  dueDomainReader,
  dueMembershipReader,
  dueOwnershipReader,
} from "../memberships/due.js";
import { createDomainChecker } from "../domains/check.js";
import {
  DOMAINS_SWEEP_EVERY_MS,
  DOMAINS_SWEEP_CONCURRENCY,
  type DomainConsumer,
  createDomainConsumer,
  scheduleDomainSweep,
} from "../domains/consumer.js";
import { createTxtLookup } from "../domains/resolver.js";
import { createMembershipExpirer } from "../memberships/expiry.js";
import { createWorkerLogger } from "../logger.js";
import { createMfaConsumer } from "../mfa/consumer.js";
import { createOwnershipExpirer } from "../ownership/expiry.js";
import { mfaTruth } from "../mfa/truth.js";
import { createRevocationConsumer } from "../revocation/consumer.js";
import { createKeycloakSessionEnder } from "../revocation/keycloak.js";
import { createBullPublisher } from "./publisher.js";
import { RELAY_DEFAULTS, createRelay } from "./relay.js";
import { outboxStore } from "./store.js";
import { evictionPolicy, openConsumerValkey, openValkey } from "./valkey.js";

type BootCode =
  | "adapter_registry"
  | "valkey_unavailable"
  | "valkey_eviction_policy"
  | "database_unavailable"
  | "app_database_unavailable"
  | "relay_role"
  | "keycloak_unavailable"
  | "directory_domain_unavailable";

class BootError extends Error {
  readonly code: BootCode;

  constructor(code: BootCode) {
    super(`worker boot: ${code}`);
    this.code = code;
  }
}

async function step<T>(code: BootCode, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new BootError(code);
  }
}

export interface RunWorkerOptions {
  /** Test-only adapters in place of defaultAdapters(config.nodeEnv). */
  readonly adapters?: readonly AdapterDescriptor[];
  /** Test-only log destination (stdout, synchronously, otherwise). */
  readonly logStream?: DestinationStream;
}

/** The registered e-mail adapter the worker sends with, if any. */
export function emailAdapterOf(
  adapters: readonly AdapterDescriptor[],
): EmailAdapter | undefined {
  for (const adapter of adapters) {
    if (adapter.kind !== "email") continue;
    const send: unknown = Reflect.get(adapter, "send");
    if (typeof send === "function") return adapter as EmailAdapter;
  }
  return undefined;
}

export async function runWorker(
  config: WorkerConfig,
  options: RunWorkerOptions = {},
): Promise<void> {
  const logger = createWorkerLogger(config.logLevel, options.logStream);
  const mailpit =
    config.email.mailpitUrl === undefined
      ? []
      : [
          createMailpitEmail({
            url: config.email.mailpitUrl,
            from: config.email.from,
          }),
        ];
  const adapters: readonly AdapterDescriptor[] = [
    ...mailpit,
    ...(options.adapters ?? defaultAdapters(config.nodeEnv)),
  ];
  try {
    buildRegistry(adapters, {
      nodeEnv: config.nodeEnv,
    });
  } catch (error) {
    if (!(error instanceof AdapterRegistryError)) throw error;
    logger.fatal(
      {
        code: "adapter_registry" satisfies BootCode,
        registryCode: error.code,
        index: error.index,
      },
      "worker.boot_failed",
    );
    process.exit(1);
  }
  let valkey: Redis | undefined;
  let consumerValkey: Redis | undefined;
  let database: RelayDatabase | undefined;
  let appDatabase: Database | undefined;
  let domainWriter: DirectoryDomainWriter | undefined;
  const closeAll = async () => {
    await database?.close();
    await appDatabase?.close();
    await domainWriter?.close();
    valkey?.disconnect();
    consumerValkey?.disconnect();
  };
  const keycloak = createKeycloakSessionEnder(config.keycloak);

  try {
    const client = openValkey(config.valkey.url, {
      commandTimeoutMs: RELAY_DEFAULTS.commandTimeoutMs,
    });
    valkey = client;
    await step("valkey_unavailable", () => client.connect());
    const policy = await step("valkey_unavailable", () =>
      evictionPolicy(client),
    );
    if (policy !== "noeviction") throw new BootError("valkey_eviction_policy");

    const relayDb = openRelayDatabase(config.relayDatabase.url);
    database = relayDb;
    await step("database_unavailable", () => relayDb.ping());
    try {
      await relayDb.withRelayTx(() => Promise.resolve());
    } catch (error) {
      throw new BootError(
        error instanceof RelayRoleError ? "relay_role" : "database_unavailable",
      );
    }

    await step("keycloak_unavailable", () => keycloak.ensureToken());

    const appDb = openDatabase(config.database.url);
    appDatabase = appDb;
    await step("app_database_unavailable", () => appDb.ping());
    // P6-06d (ADR 0086): the directory_domain_writer handle, only when
    // the domain check is configured (fail closed otherwise).
    if (config.domains !== undefined) {
      // The claim runs inside the cell transaction that holds the claim
      // FOR UPDATE (ADR 0086), so the call is bounded tightly: 2 s to
      // connect, 3 s per statement, 5 s per query on the client, and at
      // most one connection per claim the sweep settles at once.
      const writer = openDirectoryDomainWriter(config.domains.directoryUrl, {
        maxConnections: DOMAINS_SWEEP_CONCURRENCY,
        statementTimeoutMs: 3_000,
        queryTimeoutMs: 5_000,
      });
      domainWriter = writer;
      await step("directory_domain_unavailable", () => writer.ping());
    }
    consumerValkey = openConsumerValkey(config.valkey.url);
  } catch (error) {
    await closeAll();
    const code = error instanceof BootError ? error.code : "unexpected";
    logger.fatal({ code }, "worker.boot_failed");
    process.exit(1);
  }

  const publisher = createBullPublisher(valkey, {
    retentionSeconds: RELAY_DEFAULTS.jobRetentionSeconds,
  });
  const relay = createRelay({
    database,
    store: outboxStore,
    publisher,
    logger,
    deadLetterAfter: config.outbox.deadLetterAfter,
  });
  const client = valkey;
  const consumer = createRevocationConsumer({
    connection: consumerValkey,
    deps: {
      keys: {
        async set(key, ttlSeconds) {
          await client.set(key, "1", "EX", ttlSeconds);
        },
      },
      keycloak,
      logger,
      ttlSeconds: config.revocation.ttlSeconds,
    },
  });
  const mfa = createMfaConsumer({
    connection: consumerValkey,
    deps: { truth: mfaTruth(database), keycloak, logger },
  });
  const clock = { now: () => Date.now() };
  const access = createAccessConsumer({
    connection: consumerValkey,
    deps: {
      expirer: createAccessExpirer({
        database: appDatabase,
        clock,
        ids: createUuidV7Generator({ clock }),
      }),
      due: dueReader(database),
      logger,
    },
  });

  const invitationIds = createUuidV7Generator({ clock });
  const invitations = createInvitationConsumer({
    connection: consumerValkey,
    deps: {
      sender: createInvitationSender({
        database: appDatabase,
        clock,
        email: emailAdapterOf(adapters),
        linkBase: config.invitations.linkBase,
        cellId: config.cellId,
      }),
      activator: createInvitationActivator({
        database: appDatabase,
        clock,
        accounts: keycloak,
      }),
      expirer: createInvitationExpirer({
        database: appDatabase,
        clock,
        ids: invitationIds,
      }),
      due: dueInvitationReader(database),
      logger,
      // P6-06c (ADR 0085): invitations.bulk and the sweep's stale batches.
      batches: createInvitationBatchProcessor({
        database: appDatabase,
        clock,
        ids: invitationIds,
        logger,
      }),
      staleBatches: staleBatchReader(database),
    },
  });

  // P6-06b (ADR 0084): temporary memberships: the expiry record, the
  // 7-day notice and their 5-minute sweep.
  const memberships = createMembershipConsumer({
    connection: consumerValkey,
    deps: {
      expirer: createMembershipExpirer({
        database: appDatabase,
        clock,
        ids: createUuidV7Generator({ clock }),
      }),
      due: dueMembershipReader(database),
      logger,
      // P6-06c (ADR 0085): ownership.expire and the sweep's transfer part.
      ownership: createOwnershipExpirer({ database: appDatabase, clock }),
      ownershipDue: dueOwnershipReader(database),
    },
  });

  // P6-06d (ADR 0086): e-mail domain checks, re-checks and releases, and
  // their 1-minute sweep; not started without DNS_RESOLVERS and
  // DIRECTORY_DOMAIN_DATABASE_URL (claims then stay pending).
  const domains: DomainConsumer | undefined =
    config.domains === undefined || domainWriter === undefined
      ? undefined
      : createDomainConsumer({
          connection: consumerValkey,
          deps: {
            checker: createDomainChecker({
              database: appDatabase,
              directory: domainWriter,
              lookup: createTxtLookup(config.domains.resolvers),
              schedule: DOMAIN_SCHEDULE,
              clock,
            }),
            due: dueDomainReader(database),
            logger,
          },
        });

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "worker.stopping");
    void (async () => {
      let code = 0;
      try {
        await relay.stop();
        await consumer.close();
        await mfa.close();
        await access.close();
        await invitations.close();
        await memberships.close();
        await domains?.close();
        await publisher.close();
        await closeAll();
      } catch {
        code = 1;
      }
      logger.info({ exitCode: code }, "worker.stopped");
      process.exit(code);
    })();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  try {
    await scheduleSweep(publisher);
    await scheduleInvitationSweep(publisher);
    await scheduleMembershipSweep(publisher);
    if (domains !== undefined) await scheduleDomainSweep(publisher);
  } catch {
    // Valkey answered a moment ago; a failed upsert is a boot failure too.
    await relay.stop();
    await consumer.close();
    await mfa.close();
    await access.close();
    await invitations.close();
    await memberships.close();
    await domains?.close();
    await publisher.close();
    await closeAll();
    logger.fatal({ code: "valkey_unavailable" }, "worker.boot_failed");
    process.exit(1);
  }
  relay.start();
  logger.info(
    {
      deadLetterAfter: config.outbox.deadLetterAfter,
      revocationTtlSeconds: config.revocation.ttlSeconds,
      accessSweepEveryMs: SWEEP_EVERY_MS,
      invitationSweepEveryMs: INVITATIONS_SWEEP_EVERY_MS,
      membershipSweepEveryMs: MEMBERSHIPS_SWEEP_EVERY_MS,
      domainSweepEveryMs: domains === undefined ? null : DOMAINS_SWEEP_EVERY_MS,
      emailAdapter: emailAdapterOf(adapters)?.id ?? null,
    },
    "worker.started",
  );
}
