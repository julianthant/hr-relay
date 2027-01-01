import type { DatabaseSync } from "node:sqlite";
import { mintDuoCeremonyLeaseToken, retireDuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import type { AuthorityRepositories, RunRepository } from "../authority-repositories.js";
import type { AuthorityConnection } from "../authority-repositories/connection.js";
import { bindNativeOperations } from "../authority-repositories/native-operations.js";
import { createEvidenceReceiptRepositories } from "../authority-repositories/evidence-receipts.js";
import { assertCommandIdentity, createBulkReservationReads, createCommandJournalRepositories, listStarts } from "../authority-repositories/command-journal.js";
import { createLifecycleJournalRepository } from "../authority-repositories/lifecycle-journal.js";
import { createRunOutcomeRepositories } from "../authority-repositories/run-outcome-records.js";
import { createRunQueryRepository } from "../authority-repositories/run-queries.js";
import { createRunMutationRepository } from "../authority-repositories/run-mutations.js";
import { createDelegationRepositories } from "../authority-repositories/delegation-dependencies.js";
import { createWriteRepositories } from "../authority-repositories/write-intents.js";
import { createRunAdmissionRepository } from "../authority-repositories/run-admission.js";
import { createRunClaimRepository } from "../authority-repositories/run-claims.js";
import { createDiagnosticBundleRepository } from "../authority-repositories/diagnostic-bundles.js";
import { createNotificationRepository } from "../authority-repositories/notifications.js";
import { createStartPlanRepository } from "../authority-repositories/start-plans.js";
import { createDuoCeremonyLeaseRepository } from "../authority-repositories/duo-ceremony-leases.js";
import { createWorkerPoolRepository } from "../authority-repositories/worker-pools.js";
import { createRunSessionRepository } from "../authority-repositories/run-sessions.js";
import { bindAssistantRepositories } from "./assistant-repository-binding.js";
import { bindNativeRepositories, type NativeRepositoryBinding } from "./native-repository-binding.js";

type BoundMethods = "bulkReservations" | "nativeOperations" | "assertCommandIdentity" | "mintCeremonyToken" | "retireCeremonyToken";

export function bindStoppedLayoutParentsOf(prepare: AuthorityConnection["prepare"]) {
  const reservations = createBulkReservationReads({ prepare, savepointRollbacks: () => 0 });
  return (childId: string) => reservations.parentsOf(childId);
}

export function bindAuthorityConnection(database: DatabaseSync, ports: Omit<AuthorityConnection, BoundMethods> & Readonly<{ savepointRollbacks(): number }>): AuthorityConnection {
  const access = { ...ports, bulkReservations: createBulkReservationReads(ports) };
  const connection: AuthorityConnection = {
    ...access,
    nativeOperations: bindNativeOperations(database, (table, row, schema) => access.parseNativeRow(table, row, schema)),
    assertCommandIdentity: (record, parentCommandId) => { assertCommandIdentity(connection, record, parentCommandId); },
    mintCeremonyToken: mintDuoCeremonyLeaseToken,
    retireCeremonyToken: retireDuoCeremonyLeaseToken,
  };
  return connection;
}

function buildRunRepository(connection: AuthorityConnection): RunRepository {
  return Object.freeze({
    ...createRunAdmissionRepository(connection),
    ...createRunQueryRepository(connection),
    ...createRunClaimRepository(connection),
    ...createRunMutationRepository(connection),
  });
}

export function buildAuthorityRepositories(connection: AuthorityConnection,
  { database, state, changeKey, cursorOffset, epoch }: Omit<NativeRepositoryBinding, keyof AuthorityConnection> & { epoch: () => number }): AuthorityRepositories {
  const withReadSnapshot: AuthorityConnection["withReadSnapshot"] = read => connection.withReadSnapshot(read);
  const authorityWrite: AuthorityConnection["authorityWrite"] = (table, write) => connection.authorityWrite(table, write);
  const afterAuthorityCommit: AuthorityConnection["afterAuthorityCommit"] = publish => connection.afterAuthorityCommit(publish);
  const readRecord: AuthorityConnection["readRecord"] = (table, key, schema) => connection.readRecord(table, key, schema);
  const assistant = bindAssistantRepositories({ database, epoch, withReadSnapshot, authorityWrite, afterAuthorityCommit });
  const native = bindNativeRepositories({ database, state, changeKey, cursorOffset, withReadSnapshot, authorityWrite, readRecord });
  const { settings, generated, imports } = native;
  return Object.freeze({
    assistantModelPreference: assistant.modelPreference(),
    assistantAuthorization: assistant.authorization(),
    get assistantHistory() { return assistant.assistantHistory(); },
    assistantAppliedEdits: assistant.assistantAppliedEdits,
    get assistantProposals() { return assistant.assistantProposals(); },
    assistantChains: assistant.chains(),
    assistantRunWatches: assistant.runWatches(),
    workbooks: native.workbooks(),
    timelineEvents: native.timeline(),
    ...createRunOutcomeRepositories(connection, ids => listStarts(connection, "refused", ids).length > 0),
    ...createEvidenceReceiptRepositories(connection),
    runs: buildRunRepository(connection),
    diagnosticBundles: createDiagnosticBundleRepository(connection),

    intakeSessions: imports.sessions,
    intakeManifests: imports.manifests,

    operatorXlsxExports: generated.exports,
    failureResolution: native.failureResolution(),
    startPlans: createStartPlanRepository(connection),
    duoCeremonyLeases: createDuoCeremonyLeaseRepository(connection),
    exclusiveSessionLeases: native.exclusiveSessionLeases(),
    ocrReviews: native.ocrReviews(),
    workerPools: createWorkerPoolRepository(connection),
    workerSlots: native.workerSlots(),
    runSessions: createRunSessionRepository(connection),
    ...createCommandJournalRepositories(connection),
    lifecycleJournal: createLifecycleJournalRepository(connection),
    ...createDelegationRepositories(connection),
    notifications: createNotificationRepository(connection),
    ...native.notificationMetadata(),
    settingsCurrent: settings.settingsCurrent,
    runtimeConfig: settings.runtimeConfig,
    ...createWriteRepositories(connection),
    generatedArtifacts: generated,
    artifactOutbox: generated.outbox,
    artifactSinkHeads: generated.heads,
  });
}
