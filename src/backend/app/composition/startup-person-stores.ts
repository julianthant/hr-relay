import { randomUUID } from "node:crypto";
import type { Clock } from "../../../rules/time/clock.js";
import { appendEmergencyFault } from "../../logs/emergency-faults.js";
import { createProfileSession } from "../../profiles/profile-session.js";
import { createProfileRegistry } from "../../profiles/registry.js";
import { RunRecordService } from "../../runs/lifecycle/run-record-service.js";
import { reconcileStoppedStartupCrash, StartupCrashRecoveryRefusedError } from "../../runs/lifecycle/startup-crash-recovery.js";
import { createRunQueueProjection } from "../../runs/projections/run-queue-projection.js";
import { currentBuildId } from "../../runtime/build-id.js";
import { createNativeBrowserProbe } from "../../runtime/browser/native-browser.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { readBootSettings } from "../../runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../storage/admission/lifetime-lock.js";
import { appendLocalDebug } from "../../storage/events/local-debug-log.js";
import { buildVersion, createStartupPersonStores } from "../../storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { createTransactionHistory } from "../../storage/sqlite/transaction-history.js";
import { DESCRIPTORS, READABLE_WORKFLOW_MODULES, descriptorSetHash, SERVER_REGISTRY, workflowQueueCapabilities } from "../registries/workflow-registry.js";
import { attachStorageSlowOperations, createSlowOperationEvents, withStoppedMachineStorage } from "./storage-compose.js";
import { composeProfileRuntime } from "./profile-runtime.js";

function rebuildQueue(staged: AuthorityDatabase, info: { stateRoot: string; appVersion: string; clock: Clock; setHash: ReturnType<typeof descriptorSetHash> }) {
  const { stateRoot, appVersion, clock, setHash } = info;
  const projection = createRunQueueProjection({
    timeline: staged.authority.timelineEvents,
    reader: new RunRecordService({ database: staged, clock,
      ids: { uuid: () => { throw new Error("restore projector cannot mint ids"); } },
      publishQueued: () => { throw new Error("restore projector cannot publish runs"); },
    }),
    stateRoot,
    clock,
    appVersion,
    descriptorSetHash: setHash,
    ledger: createTransactionHistory(staged.authority),
    queueCapabilities: workflowQueueCapabilities,
    authority: {
      queueParents: envelopes => staged.authority.dependencies.parents(envelopes),
      listCheckpoints: (workflowId, itemId) => staged.authority.runCheckpoints.listByItem(workflowId, itemId),
      listGateResults: runId => staged.authority.gateResults.listByRun(runId),
      runStateFacts: staged.authority.runStateFacts,
      listWorkerPools: () => staged.authority.workerPools.list(),
      listRunBatches: () => staged.authority.runSessions.list(),
      getRunBatch: (id) => staged.authority.runSessions.get(id),
      getFailure: (failureId) => staged.authority.failures.get(failureId),
      writeInFlight: runId => staged.authority.writeIntents.listByRun(runId).some(intent => intent.status === "attempting"),
      delegationWait: runId => staged.authority.dependencies.waitState(runId),
      getReceipt: (runId) => staged.authority.evidenceReceipts.findByRun(runId),
      canonicalPerson: (runId) => staged.custody.canonicalPerson(runId),
      latestCheckpoint: (workflowId, itemId, nodeId) =>
        staged.authority.runCheckpoints.latest(workflowId, itemId, nodeId),
    },
    descriptors: { resolve: (workflowId: string) => SERVER_REGISTRY[workflowId]?.descriptor },
  });
  projection.rebuildFromAuthority();
  const health = projection.health();
  if (health.state === "degraded") {
    throw new Error(
      `projection rebuild over the staged restore is degraded: ${health.lastError ?? "unknown"}`,
    );
  }
}

function rebuildStagedProjections(
  stateRoot: string,
  appVersion: string,
  clock: Clock,
  admission: RuntimeAdmission,
): (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation) => Promise<void> {
  const setHash = descriptorSetHash(DESCRIPTORS.map((descriptor) => descriptor.contractFingerprint));
  return async (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation): Promise<void> => {
    const stagedAdmission = admission.stopped.stoppedRestoreProjection(stagedPath, restoreAdmission);
    let staged: AuthorityDatabase;
    try {
      const slowOperations = createSlowOperationEvents("http", clock);
      staged = AuthorityDatabase.stopped.openStoppedRestoreProjection(
        { admission: stagedAdmission,
        input: { path: stagedPath, busyTimeoutMs: 5000, migrationOwner: "rebuild-storage-restore" },
        clock,
        slowOperation: slowOperations.hook },
      );
      attachStorageSlowOperations(slowOperations, staged, clock, stateRoot);
    } catch (error) {
      stagedAdmission.release();
      throw error;
    }
    try {
      rebuildQueue(staged, { stateRoot, appVersion, clock, setHash });
    } finally {
      staged.close();
      stagedAdmission.release();
    }
  };
}

export const { resumePendingAutomaticRestore, restoreNewestPersonBackup, upgradeRegisteredPersonStores,
  initializeRegisteredPersonStores, prepareApplicationDataWorkspace } = createStartupPersonStores({
  startupBuild: currentBuildId,
  withStoppedMachineStorage, profileBrowserClosure, appendEmergencyFault, rebuildStagedProjections,
  openStoppedStartupRecovery(machine, admission, clock) {
    const slowOperations = createSlowOperationEvents("boot", clock);
    slowOperations.attach({ emit: ({ correlationId: _correlationId, ...event }) =>
      appendLocalDebug({ stateRoot: machine.stateRoot, build: buildVersion(), now: clock.now(), event: { ...event, pinned: false } }) });
    return AuthorityDatabase.stopped.openStoppedStartupRecovery(admission, clock, slowOperations.hook);
  },
  reconcileStoppedStartupCrash(input) {
    const lifecycle = new RunRecordService({ database: input.database, clock: input.clock, ids: { uuid: randomUUID },
      publishQueued: () => { throw new Error("startup-crash-recovery-cannot-enqueue"); } });
    reconcileStoppedStartupCrash({ ...input, lifecycle });
  },
  StartupCrashRecoveryRefusedError, composeProfileRuntime, createProfileSession, createProfileRegistry,
  readableWorkflowDescriptors: () => READABLE_WORKFLOW_MODULES.map(module => module.descriptor),
  async upgradeStoppedControl(control, hostFacts, clock) {
    const { upgradeStoppedMachineControl } = await import("../../storage/maintenance/upgrade.js");
    const { composeStoppedControlCredentialInventory } = await import("./profile-credential-inventory.js");
    await upgradeStoppedMachineControl(control, { plan: false, hostFacts }, { clock, composeInventory: composeStoppedControlCredentialInventory, createProbe: createNativeBrowserProbe });
  },
  openFixedLayoutSource(machine, admission, clock) {
    const slowOperations = createSlowOperationEvents("http", clock);
    const database = AuthorityDatabase.stopped.openFixedLayoutSource({ machine, admission, clock, slowOperation: slowOperations.hook });
    attachStorageSlowOperations(slowOperations, database, clock, admission.stateRoot);
    return database;
  },
  readBootSettings,
});
