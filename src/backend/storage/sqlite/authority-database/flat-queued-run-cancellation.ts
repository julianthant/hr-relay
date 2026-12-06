import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PredecessorRunRecordSchema } from "../../../../models/run/record.js";
import { createRunTerminalEvidenceResult } from "../../../../models/run/result.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { localDatePart, type Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { InstallationLease } from "../../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../../admission/process-root.js";
import { assertCredentialCopyResourcesClosed } from "../../maintenance/profile-custody.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { existingDatabaseLocation } from "../authority-connection.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import { flatQueuedRunCancellationInventory } from "../authority-stopped-reads.js";
import { insertNativeCommand, settleNativeCommand } from "../command-record-row.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { runRecordColumns, transitionStoredRun } from "../run-record-row.js";
import { appendPredecessorTimelineEvent } from "../timeline-repository.js";
import { readFlatQueuedRunCancellation } from "./stopped-inventories.js";

type CancellationCandidate = ReturnType<typeof flatQueuedRunCancellationInventory>["candidates"][number];

function cancelQueuedRun(database: DatabaseSync, current: CancellationCandidate, now: string, clock: Clock): void {
  const commandId = randomUUID();
  const lifecycle = { state: "terminal" as const, outcome: "cancelled" as const, endedAt: now,
    errorSummary: "cancelled offline: stale queued run" };
  const request = { commandId, runId: current.envelope.runId, expectedVersion: current.version, lifecycle };
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", commandId, operation: "transition", request,
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0transition\0${canonicalJsonStringify(request)}`),
    fence: { kind: "version", expectedVersion: current.version }, recordedAt: now });
  // The terminal transition drops pause, so the paused-run refusal reads the current record.
  if (Object.hasOwn(current, "pause")) throw new Error("queued-run-cancellation-pause-refused");
  const updated = transitionStoredRun(current, PredecessorRunRecordSchema.parse({ ...current, lifecycle }), now, PredecessorRunRecordSchema);
  const entries = Object.entries(runRecordColumns(updated, PredecessorRunRecordSchema)).filter(([key]) => key !== "id" && key !== "pause_state");
  const changes = Number(database.prepare(`UPDATE runs SET ${entries.map(([key]) => `${key} = ?`).join(",")} WHERE id = ? AND version = ?`)
    .run(...entries.map(([, value]) => value), updated.envelope.runId, current.version).changes);
  if (changes !== 1) throw new Error("run-version-fence-lost");
  insertNativeCommand(database, command);
  const audit = RunLifecycleCommandAuditRecordSchema.parse({ kind: "run-lifecycle", auditId: commandId, request: command,
    result: { kind: "run", runId: current.envelope.runId, appliedVersion: updated.version, terminal: { outcome: "cancelled", endedAt: now } }, completedAt: now });
  database.prepare("INSERT INTO command_audits(id,command_id,code,payload_json,created_at) VALUES(?,?,NULL,?,?)")
    .run(commandId, commandId, canonicalJsonStringify(audit), now);
  settleNativeCommand(database, audit);
  const result = createRunTerminalEvidenceResult(updated, { kind: "lifecycle-evidence", outcome: "cancelled", commandId: command.commandId,
    auditId: audit.auditId, requestFingerprint: command.requestFingerprint, appliedVersion: updated.version });
  database.prepare("INSERT INTO run_results(run_id,workflow,attempt,result_digest,payload_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(result.runId, result.workflowId, result.attempt, result.resultDigest, canonicalJsonStringify(result), result.createdAt);
  appendPredecessorTimelineEvent(database, { schemaVersion: 1, eventId: lifecycleCommandId("timeline-lifecycle", commandId), workflow: updated.envelope.workflow,
    scope: { kind: "run", runId: updated.envelope.runId }, occurredAt: now, recordedAt: now, retentionDate: localDatePart(clock.now()),
    source: { kind: "native" }, payload: { kind: "span", event: { t: "span.ended", kind: "run", outcome: "cancelled",
      pid: process.pid, ts: now, workflow: updated.envelope.workflow, runId: updated.envelope.runId, attempt: updated.envelope.attempt,
      traceId: updated.envelope.traceId, spanPath: updated.envelope.traceId } } });
}

type CancellationScope = Readonly<{ database: DatabaseSync; path: string; expectedDigest: string; clock: Clock; assertHeld: () => void }>;

function cancelCapturedRuns({ database, path, expectedDigest, clock, assertHeld }: CancellationScope): string[] {
  const inventory = flatQueuedRunCancellationInventory(database, join(dirname(path), "artifacts"), assertCredentialCopyResourcesClosed);
  if (inventory.digest !== expectedDigest) throw new Error("queued-run-cancellation-capture-changed");
  const now = clock.now().toISOString();
  for (const current of inventory.candidates) cancelQueuedRun(database, current, now, clock);
  if (inventory.candidates.length > 0) database.prepare("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=NULL,search_state='invalid',updated_at=? WHERE id=1").run(now);
  inspectNativeAuthority(database, 6); assertHeld();
  database.exec("COMMIT");
  return inventory.candidates.map(run => run.envelope.runId);
}

function cancelInTransaction(scope: CancellationScope, lease: InstallationLease, restore: OfflineMaintenanceOperation): string[] {
  const { database } = scope;
  database.exec("BEGIN IMMEDIATE");
  try {
    return cancelCapturedRuns(scope);
  } catch (error) {
    try { database.exec("ROLLBACK"); }
    catch (rollback) { throw retainAuthoritySourceClosure([error, rollback], { database, admission: lease, restore }); }
    throw error;
  }
}

type CancellationInput = Readonly<{ browserClosure: ProfileBrowserClosure; lease: InstallationLease; restore: OfflineMaintenanceOperation;
  expectedDigest: string; clock: Clock }>;

async function heldCancellationSource({ browserClosure, lease, restore, expectedDigest, clock }: CancellationInput) {
  const { assertInstallationLease: assertLease, inspectFlatOfflineRunMaintenance } = await import("../../admission/installation.js");
  const assertInstallationLease: typeof import("../../admission/installation.js").assertInstallationLease = assertLease;
  const { probeFlatBrowserInventoryClosed } = await import("../../maintenance/profile-inventory.js");
  assertInstallationLease(lease);
  if (lease.mode !== "exclusive") throw new Error("queued-run-cancellation-exclusive-required");
  const workspace = lease.readInstallationContext().workspace;
  const installation = inspectFlatOfflineRunMaintenance(workspace);
  const stateRoot = lease.locator.stateRoot, path = join(stateRoot, "state.db");
  const assertHeld = () => {
    lease.assertHeld(); assertOfflineMaintenanceForProcessRoot(restore, installation.processLockRoot);
    lease.assertOfflineMaintenance(restore);
    if (canonicalJsonStringify(inspectFlatOfflineRunMaintenance(workspace)) !== canonicalJsonStringify(installation)
      || lease.locator.installationId !== installation.installationId) throw new Error("queued-run-cancellation-installation-changed");
  };
  assertHeld(); requireDatabaseSourcePath(path);
  const initial = await readFlatQueuedRunCancellation(path);
  if (initial.digest !== expectedDigest) throw new Error("queued-run-cancellation-capture-changed");
  await probeFlatBrowserInventoryClosed(lease, restore, stateRoot, clock, browserClosure);
  assertHeld();
  return { path, assertHeld };
}

// This finite native6 command cannot grant ordinary profile runtime authority.
/** Cancels a flat native6 database's captured queued runs offline under an exclusive installation lease. */
export async function cancelQueuedRunsNative6(input: CancellationInput) {
  const { lease, restore, expectedDigest, clock } = input;
  const { path, assertHeld } = await heldCancellationSource(input);
  const database = new DatabaseSync(existingDatabaseLocation(path), { enableForeignKeyConstraints: true, allowExtension: false, timeout: 5000 });
  let runIds: string[] | undefined;
  let failure: { error: unknown } | undefined;
  try { runIds = cancelInTransaction({ database, path, expectedDigest, clock, assertHeld }, lease, restore); }
  catch (error) { failure = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(failure === undefined ? [error] : [failure.error, error], { database, admission: lease, restore }); }
  if (failure !== undefined) throw failure.error;
  if (runIds === undefined) throw new Error("queued-run-cancellation-result-unavailable");
  return runIds;
}
