import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { projectCandidates } from "../../src/backend/runs/projections/read-model/notification-view.js";
import { notificationSourceId } from "../../src/backend/runs/notifications/inbox.js";
import type { NotificationObservation } from "../../src/backend/runs/notifications/observation.js";
import { insertNativeCommand, settleNativeCommand } from "../../src/backend/storage/sqlite/command-record-row.js";
import { initialFailureColumns, initialNotificationColumns } from "../../src/backend/storage/sqlite/native-record-row.js";
import { NotificationPublicationSchema } from "../../src/backend/storage/sqlite/notification-publications.js";
import { runSettlementColumns } from "../../src/backend/storage/sqlite/run-settlement-row.js";
import { NotificationRecordSchema } from "../../src/models/notifications/notifications.js";
import { completionFromAuthorization } from "../../src/models/run/completion.js";
import { RunRecordSchema, type RunRecord } from "../../src/models/run/record.js";
import { createRunTerminalEvidenceResult, deriveRunResultDigest, deriveTerminalDependencyDigest, deriveTerminalFailureDigest,
  RunDryRunPreviewResultSchema, RunResultRecordSchema, type RunResultRecord } from "../../src/models/run/result.js";
import { FailureTerminalAuthorizationRecordSchema } from "../../src/models/run/terminal-authorization.js";
import { FailureRecordSchema, type FailureRecord } from "../../src/models/trust/failure.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../src/rules/commands/commands.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../src/rules/identity/ids.js";
import { projectNotificationTrigger } from "../../src/rules/notifications/notification-triggers.js";
import { canonicalJsonStringify } from "../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";

type Audit = ReturnType<typeof RunLifecycleCommandAuditRecordSchema.parse>;
export type SettledRun = Readonly<{ run: RunRecord; result?: RunResultRecord; failure?: FailureRecord; audit?: Audit }>;
type Template = Readonly<{ workflow: AnyWorkflowDescriptor; failure?: FailureRecord | undefined }>;
type Identify = (kind: string) => string;

const PREVIEW_SCHEMA_HASH = deriveSchemaHash(RunDryRunPreviewResultSchema, "output");

function settleDone(workflow: AnyWorkflowDescriptor, run: RunRecord, endedAt: string): SettledRun {
  const { runId, attempt, workflow: workflowId, descriptorVersion, contractFingerprint, configFingerprint, configSnapshotId } = run.envelope;
  const value = RunDryRunPreviewResultSchema.parse({ kind: "dry-run-preview", externalCommit: "none", coverage: { state: "full" },
    steps: descriptorRuntimeNodes(workflow).map(node => ({ nodeId: node.id, state: "exercised" })) });
  const result = { schemaHash: PREVIEW_SCHEMA_HASH, value }, resultDigest = deriveRunResultDigest(result);
  return {
    run: RunRecordSchema.parse({ ...run, completion: { ...run.completion, resultDigest } }),
    result: RunResultRecordSchema.parse({ runId, attempt, workflowId, descriptorVersion, contractFingerprint, configFingerprint, configSnapshotId,
      resultSchemaHash: PREVIEW_SCHEMA_HASH, result, resultDigest, dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: endedAt }),
  };
}

function settleFailed(template: FailureRecord | undefined, run: RunRecord, id: Identify): SettledRun {
  const { completion, envelope: { runId, traceId, workflow: workflowId, attempt, descriptorVersion, contractFingerprint } } = run;
  if (template === undefined || completion?.kind !== "failed") throw new Error("seeded-store-native-failure-missing");
  const failure = FailureRecordSchema.parse({ ...template, failureId: id("failure"), runId, traceId });
  const { expectedVersion, claim, authorizedAt } = completion;
  const authorization = FailureTerminalAuthorizationRecordSchema.parse({ kind: "failed", runId, workflowId, attempt, descriptorVersion,
    contractFingerprint, expectedVersion, claim, authorizedAt, failureId: failure.failureId });
  const settled = RunRecordSchema.parse({ ...run, lifecycle: { ...run.lifecycle, failureId: failure.failureId },
    completion: completionFromAuthorization(authorization) });
  return { run: settled, failure, result: createRunTerminalEvidenceResult(settled, { kind: "failed-evidence", authorization,
    failureDigest: deriveTerminalFailureDigest(failure) }) };
}

function settleCancelled(run: RunRecord, endedAt: string, id: Identify): SettledRun {
  const { version, lifecycle, envelope: { runId } } = run;
  const commandId = id("cancel"), expectedVersion = version - 1;
  const request = { commandId, runId, expectedVersion, lifecycle };
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", commandId, operation: "transition", request,
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0transition\0${canonicalJsonStringify(request)}`),
    fence: { kind: "version", expectedVersion }, recordedAt: endedAt });
  const audit = RunLifecycleCommandAuditRecordSchema.parse({ kind: "run-lifecycle", auditId: commandId, request: command,
    result: { kind: "run", runId, appliedVersion: version, terminal: { outcome: "cancelled", endedAt } }, completedAt: endedAt });
  return { run, audit, result: createRunTerminalEvidenceResult(run, { kind: "lifecycle-evidence", outcome: "cancelled",
    commandId: command.commandId, auditId: audit.auditId, requestFingerprint: command.requestFingerprint, appliedVersion: version }) };
}

export function settledRun({ workflow, failure }: Template, run: RunRecord, id: Identify): SettledRun {
  if (run.lifecycle.state !== "terminal") return { run };
  const { outcome, endedAt } = run.lifecycle;
  if (outcome === "done") return settleDone(workflow, run, endedAt);
  if (outcome === "failed") return settleFailed(failure, run, id);
  return outcome === "cancelled" ? settleCancelled(run, endedAt, id) : { run };
}

export function insertRow(database: DatabaseSync, table: "runs" | "run_failures" | "run_results" | "notifications" | "command_audits",
  columns: Readonly<Record<string, SQLInputValue>>): void {
  const keys = Object.keys(columns);
  database.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(columns));
}

export function insertSettlement(database: DatabaseSync, { run, result, failure, audit }: SettledRun): void {
  if (audit !== undefined) {
    const { auditId, completedAt, request } = audit;
    insertNativeCommand(database, request);
    insertRow(database, "command_audits", { id: auditId, command_id: request.commandId, code: null, payload_json: canonicalJsonStringify(audit), created_at: completedAt });
    settleNativeCommand(database, audit);
  }
  if (failure !== undefined) insertRow(database, "run_failures", initialFailureColumns(failure));
  if (result !== undefined) insertRow(database, "run_results", runSettlementColumns(run, result));
}

function notificationRow(dedupeFingerprint: string, observations: readonly NotificationObservation[], at: string) {
  const latest = observations.at(-1);
  if (latest === undefined) throw new Error("seeded-store-notification-observation-missing");
  const notificationId = deriveStableUuid("relay-bench-native", `notification/${dedupeFingerprint}`), count = observations.length;
  const publications = observations.map(({ event, source }) => NotificationPublicationSchema.parse({ event, notificationId, adopted: false,
    sourceId: notificationSourceId(LOCAL_OPERATOR_ACTOR_ID, source.identity), actorId: LOCAL_OPERATOR_ACTOR_ID, occurredAt: source.occurredAt, createdAt: at }));
  const record = NotificationRecordSchema.parse({ ...projectNotificationTrigger(latest.event), notificationId, actorId: LOCAL_OPERATOR_ACTOR_ID,
    status: "unread", snooze: { state: "not-snoozed" }, count, version: count, lastSeenAt: at, createdAt: at, updatedAt: at });
  return { ...initialNotificationColumns(record), publications_json: canonicalJsonStringify(publications) };
}

export function publishFailures(database: DatabaseSync, runs: readonly SettledRun[], at: string): void {
  const failed = runs.flatMap(({ run, failure }) => failure === undefined ? [] : [{ run, failures: [failure], receipt: undefined }]);
  const groups = Map.groupBy(projectCandidates(failed, [], false).observations, ({ event }) => projectNotificationTrigger(event).dedupeFingerprint);
  for (const [dedupeFingerprint, observations] of groups) {
    insertRow(database, "notifications", notificationRow(dedupeFingerprint, observations, at));
  }
}
