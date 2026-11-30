// Every outbox job type has a consumer the worker starts at boot
// (P6-06d, architect condition of 2026-11-16 15:57Z; the gap #97 fixed
// for ownership.expire and invitations.bulk). Each topic of
// OUTBOX_TOPICS names a queue; boot.ts must call the factory whose
// BullMQ Worker reads that queue. Three topics have no consumer in this
// worker, each named here with its reason, and the list is pinned so a
// new topic without a consumer fails.
import { readFileSync } from "node:fs";
import path from "node:path";
import { OUTBOX_TOPICS } from "@bricx/db/outbox";
import { describe, expect, test } from "vitest";
import { ACCESS_QUEUE } from "../src/access/consumer.js";
import { DOMAINS_QUEUE } from "../src/domains/consumer.js";
import { INVITATIONS_QUEUE } from "../src/invitations/consumer.js";
import { MEMBERSHIPS_QUEUE } from "../src/memberships/consumer.js";
import { USERS_QUEUE } from "../src/mfa/consumer.js";
import { SESSIONS_QUEUE } from "../src/revocation/consumer.js";

const src = path.resolve(import.meta.dirname, "../src");
const code = (file: string) =>
  readFileSync(path.join(src, file), "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

/** queue -> [consumer module, its factory, the queue constant its Worker reads]. */
const CONSUMERS: Readonly<Record<string, readonly [string, string, string]>> = {
  [SESSIONS_QUEUE]: [
    "revocation/consumer.ts",
    "createRevocationConsumer",
    "SESSIONS_QUEUE",
  ],
  [USERS_QUEUE]: ["mfa/consumer.ts", "createMfaConsumer", "USERS_QUEUE"],
  [ACCESS_QUEUE]: [
    "access/consumer.ts",
    "createAccessConsumer",
    "ACCESS_QUEUE",
  ],
  [INVITATIONS_QUEUE]: [
    "invitations/consumer.ts",
    "createInvitationConsumer",
    "INVITATIONS_QUEUE",
  ],
  [MEMBERSHIPS_QUEUE]: [
    "memberships/consumer.ts",
    "createMembershipConsumer",
    "MEMBERSHIPS_QUEUE",
  ],
  [DOMAINS_QUEUE]: [
    "domains/consumer.ts",
    "createDomainConsumer",
    "DOMAINS_QUEUE",
  ],
};

/** Topics with no consumer in this worker, and why. */
const NO_CONSUMER: Readonly<Record<string, string>> = {
  "system.ping":
    "proves the outbox pipeline end to end (ADR 0056); the job waits in queue system",
  "template_items.created":
    "the module template's topic (P4-09), never written: the template is not registered",
  "sync.revoke":
    "for the sync service, consumed at P8-02 (ADR 0065); until then the job waits in queue sync",
};

/**
 * The topic pnpm new-module writes for a scaffolded module (P4-09,
 * scripts/new-module.mjs): `<queue>.created`, ids only, 128 bytes, on a
 * queue no consumer reads yet. It waits for that module's own consumer
 * task, like the template's topic above; any other topic without a
 * consumer fails.
 */
function scaffolded(
  topic: string,
  spec: {
    readonly queue: string;
    readonly keys: readonly string[];
    readonly maxBytes: number;
  },
): boolean {
  return (
    topic === `${spec.queue}.created` &&
    spec.keys.join(",") === "id,projectId" &&
    spec.maxBytes === 128 &&
    CONSUMERS[spec.queue] === undefined
  );
}

describe("boot wires a consumer for every outbox job type", () => {
  test("each topic's queue is read by a Worker whose factory boot.ts calls; the topics without one are exactly the pinned three", () => {
    const boot = code("relay/boot.ts");
    const missing: string[] = [];
    for (const [topic, spec] of Object.entries(OUTBOX_TOPICS)) {
      const { queue } = spec;
      if (topic in NO_CONSUMER) {
        expect(CONSUMERS[queue]).toBeUndefined();
        continue;
      }
      if (scaffolded(topic, spec)) continue;
      const consumer = CONSUMERS[queue];
      if (consumer === undefined) {
        missing.push(topic);
        continue;
      }
      const [file, factory, constant] = consumer;
      const module = code(file);
      expect(module).toContain(`export function ${factory}(`);
      expect(module.replace(/\s+/g, "")).toContain(`newWorker(${constant},`);
      if (!boot.includes(`${factory}(`)) missing.push(topic);
    }
    expect(missing).toEqual([]);
    expect(
      Object.keys(NO_CONSUMER).filter((t) => !(t in OUTBOX_TOPICS)),
    ).toEqual([]);
  });
});
