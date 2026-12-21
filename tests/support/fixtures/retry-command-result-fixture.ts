import { randomUUID } from "node:crypto";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { OCR_INPUT_EXAMPLE } from "../../../src/models/workflows/ocr/input.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "./phase1f-run-fixtures.js";

export function retryCommandResultFixture() {
  const descriptor = DESCRIPTORS.find(candidate => candidate.canonicalInput === StandaloneOcrCanonicalInput);
  if (descriptor === undefined) throw new Error("Standalone OCR fixture needs a registered descriptor");
  const { createdAt: at } = QUEUED_RUN;
  const failureId = randomUUID();
  const value = StandaloneOcrInput.parse({ document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId,
    fileName: "sample.pdf", formType: "oath", rosterMode: "none", reading: { kind: "subscription" } });
  const queued = RunRecordSchema.parse({ ...QUEUED_RUN,
    input: { ...QUEUED_RUN.input, raw: value, parsed: { ...QUEUED_RUN.input.parsed, value } },
    envelope: { ...QUEUED_RUN.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint } });
  const source = RunRecordSchema.parse({ ...queued, version: 2, claimGeneration: 1,
    lifecycle: { state: "terminal", outcome: "failed", endedAt: at, failureId },
    completion: { schemaVersion: 1, kind: "failed", expectedVersion: 1, claim: { workerId: "fixture-worker", claimGeneration: 1 }, authorizedAt: at, failureId } });
  const successor = RunRecordSchema.parse({ ...queued,
    envelope: { ...queued.envelope, runId: randomUUID(), retryOf: source.envelope.runId, attempt: 2 } });
  const commandId = randomUUID();
  const target = { runId: source.envelope.runId, expectedVersion: source.version };
  const request = CommandRequestSchema.parse({ commandId, target, requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    requestedAt: at, source: "dashboard", family: "run", type: "retry" });
  const affectedTargets = [{ family: "run", runId: target.runId }, { family: "run", runId: successor.envelope.runId }];
  const audit = CommandAuditRecordSchema.parse({ auditId: randomUUID(), request,
    result: { state: "applied", commandId, affectedTargets }, completedAt: at,
    versionChanges: [{ target: affectedTargets[1], before: 0, after: 1 }], affectedDependencyIds: [] });
  return { descriptor, source, successor, request, audit, lookup: { commandId: request.commandId, actor: LOCAL_OPERATOR_ACTOR_ID, target },
    receipt: { state: "recorded", commandId: request.commandId, target, successorRunId: successor.envelope.runId } as const };
}
