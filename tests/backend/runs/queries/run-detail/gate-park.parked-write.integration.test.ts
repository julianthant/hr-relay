import assert from "node:assert/strict";
import { it } from "vitest";
import { buildGateParkSection } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { WorkerSlotRecordSchema, workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import { UcpathCreateTermination, UcpathCreateTerminationOutputSchema, ucpathTerminationIdempotencyKey } from "../../../../../src/models/systems/ucpath/create-termination.js";
import { UcpathStageTermination } from "../../../../../src/models/systems/ucpath/stage-termination.js";
import { UcpathTerminationTargetSchema } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../../src/models/workflow/presentation.js";
import { WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import { deriveWriteAuthorityReason, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../../../src/rules/write-safety/write-safety.js";
import { flow } from "../../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import { FIXTURE_PARKED_WRITE_INTENT } from "../../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";

const target = UcpathTerminationTargetSchema.parse({ emplId: "10800000", expectedName: "Synthetic Person", emplRecord: "0",
  effectiveDate: "06/11/2026", template: "UC_VOL_TERM", reasonCode: "Resign - No Reason Given", lastDateWorked: "06/10/2026",
  initiatorComments: "Synthetic held check" });
const canonicalInput = defineCanonicalInput(UcpathTerminationTargetSchema, UcpathTerminationTargetSchema, [target]);
const graph = flow(UcpathTerminationTargetSchema).transaction("submit-write", { dependsOn: [],
  prepare: { uses: UcpathStageTermination, bind: ({ input }) => input },
  commit: { uses: UcpathCreateTermination, bind: ({ input }) => input },
  dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
}).build({ schema: UcpathCreateTerminationOutputSchema, dependsOn: ["submit-write"], derive: ({ outputs }) => outputs["submit-write"].output });
const descriptor = defineWorkflowDescriptor({ id: WorkflowIdSchema.parse("separations"), version: 1, contractFingerprint: "a".repeat(64),
  code: "sep", label: "Synthetic held check", icon: "ShieldCheck", category: "operations", canonicalInput, inputSubject: "eid",
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: input => `eid:${input.emplId}` }, presentation: { title: () => "Synthetic held check" },
  scenarios: ["parked-check/read"], flow: graph });

type Stale = "run" | "worker" | "intent";

function parkedOccurrence(readBack: boolean) {
  const original = WriteIntentRecordSchema.parse(FIXTURE_PARKED_WRITE_INTENT);
  assert.ok(original.status === "parked" && original.bindingProof.kind === "subject-match");
  const template = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor, version: 4, enqueuedAt: original.updatedAt,
    lifecycle: { state: "parked-write", writeIntentId: original.writeIntentId, intentGeneration: original.generation,
      parkedAt: original.updatedAt, code: "unknown", message: "Uncertain" } });
  const run = RunRecordSchema.parse({ ...template, input: { ...template.input, raw: target,
    parsed: { schemaHash: deriveSchemaHash(canonicalInput, "output"), value: target, protectedBindings: [] } } });
  const { runId, itemId, traceId, attempt: runAttempt } = run.envelope;
  const bindingProof = { ...original.bindingProof, runId, attempt: runAttempt, taskId: UcpathCreateTermination.id,
    afterPrepareSpanPath: `${traceId}/submit-write/prepare` };
  const idempotencyKey = ucpathTerminationIdempotencyKey(target);
  const authorityReason = deriveWriteAuthorityReason(readBack ? "post-click-verifier-unknown" : "post-fence-commit-exception", "exception", "Uncertain");
  const intent = WriteIntentRecordSchema.parse({ ...original, runId, runAttempt, itemId, workflowId: descriptor.id,
    taskId: UcpathCreateTermination.id, system: "ucpath", idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", idempotencyKey),
    bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), authorityReason });
  assert.ok(intent.status === "parked");
  const attempt = WriteAttemptRecordSchema.parse({ writeAttemptId: intent.currentAttemptId, writeIntentId: intent.writeIntentId,
    generation: intent.generation, runId, runAttempt, leaseId: intent.bindingProof.leaseId, bindingProof: intent.bindingProof,
    bindingProofDigest: intent.bindingProofDigest, fencedAt: intent.fencedAt, recordedAt: intent.updatedAt,
    outcome: { state: "parked", code: intent.parkedCode, message: intent.message, authorityReason } });
  return { run, intent, attempt };
}

function parkedSection({ readBack = false, stale }: { readBack?: boolean; stale?: Stale } = {}) {
  const { run, intent, attempt } = parkedOccurrence(readBack);
  const { runId, traceId, attempt: runAttempt } = run.envelope;
  const at = intent.updatedAt;
  const event = { schemaVersion: 1, eventId: uuidOf(9801), workflow: descriptor.id, scope: { kind: "run", runId },
    occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" }, cursor: 7,
    payload: { kind: "write-parked", workflow: descriptor.id, runId, attempt: runAttempt, traceId, nodeId: "submit-write",
      writeIntentId: intent.writeIntentId, generation: intent.generation } };
  const slot = WorkerSlotRecordSchema.parse({ workerId: "separations-worker-1", workflow: descriptor.id, ordinal: 1, poolIndex: 1,
    paused: false, retiredAt: null, createdAt: at, updatedAt: at });
  const worker: WorkerMemberView = { member: workerPoolMember(slot), lifetimeId: uuidOf(9802), version: 3,
    state: stale === "worker" ? "exited" : "running", directive: "run", pid: undefined, startedAt: at,
    activity: undefined, browsers: [], exit: undefined, held: undefined };
  const deps = {
    runReader: { read: () => ({ state: "present", run }) },
    authority: { getWriteIntent: () => intent },
    workerMembers: () => [worker],
    authorityIdentity: { installationId: uuidOf(9803), profileId: uuidOf(9804) },
    timeline: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => 7, page: () => [event] },
    descriptors: { resolve: () => descriptor },
    canonical: { descriptors: { resolve: () => descriptor }, database: { authority: {
      runs: { listByWorker: () => [], get: () => stale === "run" ? { ...run, version: run.version + 1 } : run },
      writeIntents: { get: () => stale === "intent" ? { ...intent, version: intent.version + 1 } : intent },
      writeAttempts: { get: () => attempt }, workerSlots: { list: () => [slot] },
      commandAudits: { parkedWriteChecks: () => [] },
    } } },
  } as unknown as RunDetailQueryDeps;
  const response = buildGateParkSection(deps, runId, "parked-write");
  assert.ok(response.section === "parked-write");
  return response.payload;
}

it("serves the held check with exact worker and occurrence bindings and retains the typed resolution choices", () => {
  const payload = parkedSection();
  assert.ok(payload.check?.state === "available");
  assert.equal(payload.check.target.workerId, "separations-worker-1");
  assert.equal(payload.check.target.lifetimeId, uuidOf(9802));
  assert.equal(payload.check.target.expectedVersion, 3);
  assert.equal(payload.check.target.runVersion, 4);
  assert.equal(payload.check.target.writeIntentId, payload.writeIntentId);
  assert.equal(payload.check.target.intentGeneration, payload.generation);
  assert.notEqual(payload.check.target.occurrenceKeyDigest, payload.idempotencyKeyDigest);
  assert.deepEqual(payload.decision?.options.map(option => option.send), [
    { via: "action", actionKey: "check-parked-write" },
    { via: "action", actionKey: "recheck-write" },
    { via: "action", actionKey: "resolve-write-absent" },
  ]);
  const held = payload.actions.find(action => action.key === "check-parked-write");
  assert.ok(held?.kind === "command" && held.command === "check-parked-write");
  assert.deepEqual(held.checkTarget, payload.check.target);
  assert.equal(held.writeTarget?.occurrenceKeyDigest, payload.check.target.occurrenceKeyDigest);
  assert.equal(held.confirm?.body, "Submits nothing; the write stays parked.");
});

it.each(["run", "worker", "intent"] as const)("withdraws the held check when the %s is stale", stale => {
  const payload = parkedSection({ stale });
  assert.deepEqual(payload.check, { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" });
  assert.deepEqual(payload.actions.map(action => action.key), ["recheck-write", "resolve-write-absent"]);
  assert.deepEqual(payload.decision?.options.map(option => option.id), ["saved", "not-saved"]);
});

it("binds read-back and confirmed absence to separate actions after a failed read-back", () => {
  const payload = parkedSection({ readBack: true, stale: "worker" });
  assert.deepEqual(payload.actions.map(action => action.key), ["recheck-write", "read-back-check-again", "resolve-write-absent", "fail-read-back"]);
  assert.equal(payload.decision?.title, "Termination saved, but the read-back failed");
  assert.deepEqual(payload.decision?.options.map(option => [option.label, option.send]), [
    ["Check again", { via: "action", actionKey: "read-back-check-again" }],
    ["Checked by hand, continue", { via: "action", actionKey: "recheck-write" }],
    ["Withdrawn in UCPath, file again", { via: "action", actionKey: "resolve-write-absent" }],
    ["Mark as failed", { via: "action", actionKey: "fail-read-back" }],
  ]);
});
