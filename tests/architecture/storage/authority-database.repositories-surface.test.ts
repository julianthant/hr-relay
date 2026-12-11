import assert from "node:assert/strict";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { afterEach, describe, expect, it } from "vitest";
import { createAuthorityAccountingTestWorld } from "../../support/helpers/backend/authority-accounting-world.js";
import { CONFIG_SNAPSHOT, LATER, NOTIFICATION, NOW, UUID_8 } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, RUN_SESSION, START_PLAN, WORKFLOW_ID } from "../../support/fixtures/phase1f-run-fixtures.js";

const { cleanup, openDatabase, prepareRunning, claimedWorkerId, terminalizeForTrust, DIAGNOSTIC_BUNDLE } = createAuthorityAccountingTestWorld();

afterEach(cleanup);

const SURFACES = {
  runs: [
    "admission", "advanceRevision", "assertDeletionAllowed", "bumpPriority", "claimEligible", "claimNext",
    "countByTerminal", "delete", "enqueue", "findByTrace", "get", "holdAdmission", "injectCheckpointPatches",
    "listActiveOwners", "listByItem", "listByPauseState", "listBySession", "listByWorker", "listByWorkflow",
    "listChildren", "listCurrentByWorkflow", "listNonTerminal", "listNotificationSourcePage", "listPage", "listParkedAtGate", "listWorkflows",
    "nextItemAttempt", "nextWorkflowRunNumber", "quitAdmission", "releaseQuitAdmission", "renewClaim",
    "requestCancellation", "requeue", "resume", "search", "setPause", "transition", "updatePresentation",
  ],
  startPlans: ["consume", "create", "get"],
  duoCeremonyLeases: ["acquire", "get", "list", "release"],
  workerPools: ["get", "list", "plan", "retireMember"],
  runSessions: ["get", "insert", "list", "listByWorkflow", "setGrouping"],
  notifications: ["collection", "create", "findByDedupe", "fold", "get", "listByActor", "updateState"],
  diagnosticBundles: [
    "findByArtifact", "get", "insert", "insertPrepared", "listAttachments", "listByRun", "listRetentionDue", "purge",
  ],
} as const satisfies Partial<Record<keyof AuthorityRepositories, readonly string[]>>;

type CheckedRepositories = Pick<AuthorityRepositories, keyof typeof SURFACES>;

function assertSurfaces(repositories: CheckedRepositories): void {
  const differences = Object.entries(SURFACES).flatMap(([name, expected]) => {
    const actual = Object.keys(repositories[name as keyof CheckedRepositories]).sort();
    const registered: readonly string[] = expected;
    return [
      ...actual.filter(method => !registered.includes(method)).map(method => `Unregistered repository method ${name}.${method}`),
      ...registered.filter(method => !actual.includes(method)).map(method => `Stale repository surface entry ${name}.${method}`),
    ];
  });
  assert.equal(differences.join("\n"), "");
}

const REVISED_PLAN = { ...START_PLAN, version: 2 };

const CONSUME = {
  startPlanId: START_PLAN.startPlanId,
  commandId: UUID_8,
  descriptorFingerprint: START_PLAN.descriptorFingerprint,
  configFingerprint: START_PLAN.configFingerprint,
  ingressSchemaHash: START_PLAN.ingressSchemaHash,
  canonicalInputSchemaHash: START_PLAN.canonicalInputSchemaHash,
  inputFingerprint: START_PLAN.inputFingerprint,
  now: NOW,
};

describe("authority repositories reached through withAuthorityTransaction", () => {
  it("keep their exact method lists", async () => {
    const database = await openDatabase();
    database.withAuthorityTransaction(assertSurfaces);
  });

  it("names a new repository method missing from SURFACES", async () => {
    const database = await openDatabase();
    database.withAuthorityTransaction(repositories => {
      const runs = { ...repositories.runs, unregisteredMethod: () => undefined };
      expect(() => assertSurfaces({ ...repositories, runs })).toThrow("Unregistered repository method runs.unregisteredMethod");
    });
  });

  it("runs: enqueue reads back and a stale-version transition is refused", async () => {
    const database = await openDatabase();
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const queued = database.withAuthorityTransaction(repositories => {
      assert.equal(repositories.runs.enqueue(QUEUED_RUN).state, "inserted");
      const read = repositories.runs.get(RUN_ID);
      assert.ok(read);
      assert.equal(read.lifecycle.state, "queued");
      return read;
    });
    const cancel = { runId: RUN_ID, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: LATER }, now: LATER };
    const settled = database.withAuthorityTransaction(repositories => {
      const applied = repositories.runs.transition({ ...cancel, expectedVersion: queued.version });
      assert.equal(applied.state, "applied");
      const read = repositories.runs.get(RUN_ID);
      assert.ok(read);
      return read;
    });
    assert.equal(settled.version, queued.version + 1);
    assert.deepEqual(settled.lifecycle, cancel.lifecycle);
    database.withAuthorityTransaction(repositories => {
      const stale = repositories.runs.transition({ ...cancel, expectedVersion: queued.version });
      assert.equal(stale.state, "conflict");
    });
    assert.deepEqual(database.authority.runs.get(RUN_ID), settled);
  });

  it("startPlans: create reads back and a stale-version consume is refused", async () => {
    const database = await openDatabase();
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const created = database.withAuthorityTransaction(repositories => {
      const inserted = repositories.startPlans.create(REVISED_PLAN);
      assert.equal(inserted.state, "inserted");
      assert.deepEqual(repositories.startPlans.get(START_PLAN.startPlanId), inserted.record);
      return inserted.record;
    });
    database.withAuthorityTransaction(repositories => {
      const stale = repositories.startPlans.consume({ ...CONSUME, expectedVersion: REVISED_PLAN.version - 1 });
      assert.equal(stale.state, "refused");
      assert.equal(stale.state === "refused" ? stale.code : undefined, "version-mismatch");
    });
    assert.deepEqual(database.authority.startPlans.get(START_PLAN.startPlanId), created);
  });

  it("duoCeremonyLeases: acquire then release reads back the released lease", async () => {
    const database = await openDatabase();
    const workerId = claimedWorkerId(prepareRunning(database));
    const credentialKey = "ab".repeat(32);
    database.withAuthorityTransaction(repositories => {
      const acquired = repositories.duoCeremonyLeases.acquire({
        credentialKey, workerId, system: "ucpath", now: "2026-08-21T10:00:00.000Z", ttlMs: 80_000,
      });
      assert.equal(acquired.state, "acquired");
      if (acquired.state !== "acquired") throw new Error("lease was not acquired");
      assert.deepEqual(repositories.duoCeremonyLeases.get(credentialKey), acquired.lease);
      assert.equal(repositories.duoCeremonyLeases.release({ token: acquired.token, now: "2026-08-21T10:00:01.000Z" }).state, "released");
    });
    const released = database.authority.duoCeremonyLeases.get(credentialKey);
    assert.equal(released?.state, "released");
    assert.equal(released?.version, 2);
    assert.deepEqual(database.authority.duoCeremonyLeases.list(), [released]);
  });

  it("workerPools: plan reads back and a stale-version plan is refused", async () => {
    const database = await openDatabase();
    const plan = { workflow: WORKFLOW_ID, desiredWorkers: 1, requestedBy: "local-operator", now: NOW };
    database.withAuthorityTransaction(repositories => {
      assert.equal(repositories.workerPools.plan({ ...plan, expectedVersion: 0 }).state, "applied");
      assert.equal(repositories.workerPools.plan({ ...plan, expectedVersion: 0, desiredWorkers: 2 }).state, "conflict");
    });
    const pool = database.authority.workerPools.get(WORKFLOW_ID);
    assert.equal(pool?.version, 1);
    assert.equal(pool?.desiredWorkers, 1);
  });

  it("runSessions: insert reads back and grouping advances the version", async () => {
    const database = await openDatabase();
    database.withAuthorityTransaction(repositories => {
      const inserted = repositories.runSessions.insert(RUN_SESSION);
      assert.equal(inserted.state, "inserted");
      assert.deepEqual(repositories.runSessions.get(RUN_SESSION.sessionId), inserted.record);
      repositories.runSessions.setGrouping(RUN_SESSION.sessionId, inserted.record.version, true);
    });
    const session = database.authority.runSessions.get(RUN_SESSION.sessionId);
    assert.equal(session?.groupInQueue, true);
    assert.deepEqual(database.authority.runSessions.listByWorkflow(WORKFLOW_ID), [session]);
  });

  it("notifications: create reads back and a state update advances the version", async () => {
    const database = await openDatabase();
    database.withAuthorityTransaction(repositories => {
      assert.equal(repositories.notifications.create(NOTIFICATION).state, "inserted");
      assert.deepEqual(repositories.notifications.findByDedupe(NOTIFICATION.actorId, NOTIFICATION.dedupeFingerprint), repositories.notifications.get(NOTIFICATION.notificationId));
      repositories.notifications.updateState({
        notificationId: NOTIFICATION.notificationId, expectedVersion: NOTIFICATION.version,
        status: "read", snooze: NOTIFICATION.snooze, updatedAt: LATER,
      });
    });
    const notification = database.authority.notifications.get(NOTIFICATION.notificationId);
    assert.equal(notification?.status, "read");
    assert.equal(notification?.version, NOTIFICATION.version + 1);
  });

  it("diagnosticBundles: insert reads back the bundle and its attachments", async () => {
    const database = await openDatabase();
    terminalizeForTrust(database);
    database.withAuthorityTransaction(repositories => {
      const inserted = repositories.diagnosticBundles.insert(DIAGNOSTIC_BUNDLE);
      assert.equal(inserted.state, "inserted");
      assert.deepEqual(repositories.diagnosticBundles.get(DIAGNOSTIC_BUNDLE.bundleId), inserted.record);
    });
    assert.deepEqual(database.authority.diagnosticBundles.listByRun(RUN_ID).map(bundle => bundle.bundleId), [DIAGNOSTIC_BUNDLE.bundleId]);
    assert.deepEqual(
      database.authority.diagnosticBundles.listAttachments(DIAGNOSTIC_BUNDLE.bundleId).map(file => file.attachment),
      DIAGNOSTIC_BUNDLE.attachments,
    );
  });
});
