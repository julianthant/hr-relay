import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { benchPath } from "./bench-workspace.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID, NotificationIdSchema, WorkerIdSchema, WorkflowIdSchema } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";

const workflows = ["person-lookup", "onboarding", "separations"];

export function initializeKeylessWorkload(database: AuthorityDatabase) {
  const at = systemClock.now().toISOString();
  return database.withAuthorityTransaction(authority => {
    const runPage = authority.runs.listPage({ offset: 0, limit: 100 });
    const noticeIds = runPage.map(({ envelope: { runId } }) => {
      const notificationId = deriveStableUuid("relay-model-benchmark", runId);
      authority.notifications.create({ notificationId, actorId: LOCAL_OPERATOR_ACTOR_ID, dedupeFingerprint: sha256Hex(runId),
        trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
        title: "Seeded notification", summary: "Seeded model invalidation observation", links: [{ kind: "run", runId }],
        count: 1, lastSeenAt: at, version: 1, createdAt: at, updatedAt: at });
      return notificationId;
    });
    const slots = workflows.map(workflow => {
      const plan = authority.workerPools.plan({ workflow, desiredWorkers: 1, expectedVersion: 0, requestedBy: LOCAL_OPERATOR_ACTOR_ID, now: at });
      if (plan.state !== "applied") throw new Error("read-lanes-model-seed-pool-refused");
      return authority.workerSlots.allocate({ workflow, poolIndex: 1, now: at });
    });
    for (const slot of slots) {
      const lease = authority.duoCeremonyLeases.acquire({ credentialKey: sha256Hex(slot.workerId), workerId: slot.workerId, system: "ucpath", now: at, ttlMs: 5_000 });
      if (lease.state !== "acquired") throw new Error("read-lanes-model-seed-lease-refused");
    }
    authority.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 0, observedAt: at, createdAt: at, samples: [] });
    return { noticeIds, slots };
  });
}

export async function writeKeylessWorkload(admission: RuntimeAdmission, workload: ReturnType<typeof initializeKeylessWorkload>) {
  const { noticeIds: [notificationId], slots: [slot] } = workload;
  if (notificationId === undefined || slot === undefined) throw new Error("read-lanes-model-workload-empty");
  benchPath(admission.stateRoot);
  const { submitWitnessWrite } = await import("../../src/backend/storage/sqlite/witness-write-client.js");
  return submitWitnessWrite(admission, { notificationId, workerId: slot.workerId, workflow: slot.workflow }, new URL(import.meta.url));
}

const KeylessWrite = z.strictObject({ notificationId: NotificationIdSchema, workerId: WorkerIdSchema, workflow: WorkflowIdSchema });

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { runWitnessWriteWorker } = await import("../../src/backend/storage/sqlite/witness-write-worker.js");
  runWitnessWriteWorker((authority, input) => {
    const { notificationId, ...slot } = KeylessWrite.parse(input);
    const now = systemClock.now().toISOString();
    authority.notifications.updateState({ notificationId, expectedVersion: 1, status: "read", snooze: { state: "not-snoozed" }, updatedAt: now });
    authority.notificationHealth.put({ concern: "disk-space", active: true, occurrence: 1, observedAt: now, createdAt: now, samples: [] });
    const plan = authority.workerPools.plan({ workflow: slot.workflow, desiredWorkers: 2, expectedVersion: 1, requestedBy: LOCAL_OPERATOR_ACTOR_ID, now });
    if (plan.state !== "applied") throw new Error("read-lanes-model-workload-pool-refused");
    authority.workerSlots.setPaused({ workerId: slot.workerId, paused: true, now });
    const next = authority.workerSlots.allocate({ workflow: slot.workflow, poolIndex: 2, now });
    const lease = authority.duoCeremonyLeases.acquire({ credentialKey: sha256Hex(next.workerId), workerId: next.workerId, system: "ucpath", now, ttlMs: 5_000 });
    if (lease.state !== "acquired") throw new Error("read-lanes-model-workload-lease-refused");
  });
}
