import { randomUUID } from "node:crypto";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { runLifecycleRequestFingerprint } from "../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { RuntimeConfigClaimTokenSchema } from "../../../src/models/config/runtime-generation.js";
import { OCR_INPUT_EXAMPLE } from "../../../src/models/workflows/ocr/input.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandAuditRecordSchema, CommandRequestSchema, RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID, type CommandId, type PositiveInt, type RunId } from "../../../src/rules/identity/ids.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { QUEUED_RUN, RUN_SESSION_ID } from "./phase1f-run-fixtures.js";

export function retryCommandResultFixture() {
  const descriptor = DESCRIPTORS.find(candidate => candidate.canonicalInput === StandaloneOcrCanonicalInput);
  if (descriptor === undefined) throw new Error("Standalone OCR fixture needs a registered descriptor");
  const { createdAt: at } = QUEUED_RUN;
  const failureId = randomUUID();
  const value = StandaloneOcrInput.parse({ document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId,
    fileName: "sample.pdf", formType: "oath", rosterMode: "none", reading: { kind: "subscription" } });
  const queued = RunRecordSchema.parse({ ...QUEUED_RUN, sessionId: RUN_SESSION_ID, appVersion: "1.0.0",
    input: { ...QUEUED_RUN.input, raw: value, parsed: { ...QUEUED_RUN.input.parsed, value } },
    envelope: { ...QUEUED_RUN.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint } });
  const source = RunRecordSchema.parse({ ...queued, version: 2, claimGeneration: 1,
    lifecycle: { state: "terminal", outcome: "failed", endedAt: at, failureId },
    completion: { schemaVersion: 1, kind: "failed", expectedVersion: 1, claim: { workerId: "fixture-worker", claimGeneration: 1 }, authorizedAt: at, failureId } });
  const attempt = (number: number) => retryAttempt(source, RunRecordSchema.parse({ ...queued,
    envelope: { ...queued.envelope, runId: randomUUID(), retryOf: source.envelope.runId, attempt: number } }));
  return { descriptor, source, ...attempt(2), sibling: attempt(3) };
}

function retryAttempt(source: RunRecord, successor: RunRecord) {
  const at = source.createdAt;
  const commandId = randomUUID();
  const target = { runId: source.envelope.runId, expectedVersion: source.version };
  const request = CommandRequestSchema.parse({ commandId, target, requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    requestedAt: at, source: "dashboard", family: "run", type: "retry" });
  const audit = retryAuditFixture(request, target.runId, successor.envelope.runId);
  const lifecycle = retryLifecycleFixture(request.commandId, target, successor);
  return { successor, request, audit, ...lifecycle, lookup: { commandId: request.commandId, actor: LOCAL_OPERATOR_ACTOR_ID, target },
    receipt: { state: "recorded", commandId: request.commandId, target, successorRunId: successor.envelope.runId } as const };
}

export function retryAuditFixture(request: ReturnType<typeof CommandRequestSchema.parse>, source: RunId, successor: RunId) {
  const created = { family: "run", runId: successor };
  return CommandAuditRecordSchema.parse({ auditId: randomUUID(), request,
    result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: source }, created] },
    completedAt: request.requestedAt, versionChanges: [{ target: created, before: 0, after: 1 }], affectedDependencyIds: [] });
}

export function retryLifecycleFixture(operatorCommandId: CommandId, target: { runId: RunId; expectedVersion: PositiveInt },
  successor: RunRecord, sourceCommandId = operatorCommandId) {
  const commandId = lifecycleCommandId("operator-retry", operatorCommandId);
  const runtimeConfig = RuntimeConfigClaimTokenSchema.parse({ generation: 1, settingsRevision: 1,
    settingsFingerprint: "a".repeat(64), configFingerprint: successor.envelope.configFingerprint });
  const request = { ...target, commandId, sourceCommandId, runtimeConfig,
    ...(successor.appVersion === undefined ? {} : { appVersion: successor.appVersion }) };
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", operation: "retry", commandId, request,
    requestFingerprint: runLifecycleRequestFingerprint("retry", request),
    fence: { kind: "version", expectedVersion: target.expectedVersion }, recordedAt: successor.createdAt });
  const settlement = RunLifecycleCommandAuditRecordSchema.parse({ kind: "run-lifecycle", auditId: commandId,
    request: command, result: { kind: "run", runId: successor.envelope.runId, appliedVersion: 1 },
    completedAt: successor.createdAt });
  return { command, settlement };
}
