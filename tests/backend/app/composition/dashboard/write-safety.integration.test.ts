import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { CHILD_ONLY_WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { publicWriteTarget } from "../../../../../src/backend/runs/commands/write-command-target.js";
import { WireErrorSchema } from "../../../../../src/models/dashboard/primitives.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { deriveWriteAuthorityReason } from "../../../../../src/rules/write-safety/write-authority-reason.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../../../src/rules/write-safety/write-safety.js";
import type { AnyWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import { WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { writeFixtureDescriptor, writeFixtureQueuedRun, writeFixtureTransactionNode } from "../../../../support/fixtures/write-sequencer-descriptors.js";
import { startAdmissionFixture } from "../../../../support/helpers/backend/start-admission-world.js";

const WORKFLOWS = ["emergency-contact-member", "onbase"] as const;
const RESOLUTIONS = ["recheck-write", "resolve-write-absent", "fail-read-back"] as const;
type Fixture = Awaited<ReturnType<typeof startAdmissionFixture>>;

function claimWriteRun(authority: Fixture["context"]["database"]["authority"], run: ReturnType<typeof RunRecordSchema.parse>, now: string) {
  const { runId, workflow } = run.envelope;
  const { workerId } = admitFixtureSlot(authority, workflow, 1, now);
  assert.equal(authority.runs.enqueue(run).state, "inserted");
  const claimed = authority.runs.claimNext({ workflow, workerId, now });
  assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === runId);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const owner = { workerId, claimedAt: now, heartbeatAt: now };
  const validating = authority.runs.transition({ runId, expectedVersion: claimed.run.version, claim, now,
    lifecycle: { state: "validating", ...owner } });
  assert.equal(validating.state, "applied");
  const running = authority.runs.transition({ runId, expectedVersion: validating.run.version, claim, now,
    lifecycle: { state: "running", ...owner } });
  assert.equal(running.state, "applied");
  return { running: running.run, claim };
}

function parkWrite(fixture: Fixture, descriptor: AnyWorkflowDescriptor, system: "ucpath" | "onbase") {
  const { clock, context: { database } } = fixture;
  const { authority } = database;
  const runtime = authority.runtimeConfig.get(); assert.ok(runtime);
  const runId = randomUUID(), now = clock.now().toISOString();
  const base = RunRecordSchema.parse(writeFixtureQueuedRun({ runId, itemId: runId }));
  const run = RunRecordSchema.parse({ ...base, createdAt: now, updatedAt: now, envelope: { ...base.envelope,
    workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    resolvedInstance: { [system]: "test" }, configSnapshotId: runtime.configSnapshotId,
    configFingerprint: runtime.configFingerprint, enqueuedAt: now } });
  const node = writeFixtureTransactionNode(descriptor), taskId = node.commit.uses.id;
  const bindingProof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId, taskId, observedAt: now,
    afterPrepareSpanPath: `${run.envelope.traceId}/${node.id}/prepare` };
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const intent = { ...WRITE_INTENT_ATTEMPTING, workflowId: descriptor.id, itemId: run.envelope.itemId, runId, taskId, system,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest(system, WRITE_INTENT_ATTEMPTING.idempotencyKey),
    fencedAt: now, createdAt: now, updatedAt: now, bindingProof, bindingProofDigest };
  const attempt = { ...WRITE_ATTEMPT, runId, fencedAt: now, recordedAt: now, bindingProof, bindingProofDigest };
  const code = "unknown", message = "Synthetic saved-effect read could not verify the write";
  const parked = database.withAuthorityTransaction(() => {
    const { running, claim } = claimWriteRun(authority, run, now);
    assert.equal(authority.writeIntents.fenceAttempt({ intent, attempt, claim }).state, "fenced");
    const parkedIntent = authority.writeIntents.parkAttempt({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      expectedVersion: intent.version, code, message, now, authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", message) });
    const transition = authority.runs.transition({ runId, expectedVersion: running.version, claim, now,
      lifecycle: { state: "parked-write", writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, parkedAt: now, code, message } });
    assert.ok(transition.state === "applied" && parkedIntent.status === "parked");
    return { run: transition.run, intent: parkedIntent };
  });
  const parkedAttempt = authority.writeAttempts.get(intent.currentAttemptId); assert.ok(parkedAttempt?.outcome.state === "parked");
  return { ...parked, attempt: parkedAttempt, nodeId: node.id };
}

function resolutionCommand(parked: ReturnType<typeof parkWrite>, type: (typeof RESOLUTIONS)[number]) {
  const { run, intent } = parked;
  const { occurrenceKeyDigest, ...target } = publicWriteTarget({ runId: run.envelope.runId, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
    bindingProofDigest: intent.bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest });
  return { commandId: randomUUID(), family: "run", type, requestedAt: run.updatedAt, requestedBy: "local-operator", source: "dashboard",
    target, payload: { occurrenceKeyDigest } };
}

function recoverUnstartedRecheck(fixture: Fixture, runId: string) {
  const { clock, context: { database } } = fixture;
  const { authority } = database;
  const run = authority.runs.get(runId);
  if (run?.lifecycle.state !== "queued") return;
  const { workflow } = run.envelope;
  const [slot] = authority.workerSlots.active(workflow); assert.ok(slot);
  const claimed = authority.runs.claimNext({ workflow, workerId: slot.workerId, now: clock.now().toISOString() });
  assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === runId);
  const reset = testRunService(database, clock).requeue({ commandId: randomUUID(), runId, expectedVersion: claimed.run.version,
    claim: { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration }, cause: "recovery" });
  assert.ok(reset.state === "recovery-required" && reset.parked && reset.run.lifecycle.state === "parked-write");
}

it.each(WORKFLOWS.flatMap(workflowId => RESOLUTIONS.map(type => ({ workflowId, type }))))(
  "admits $type for a parked $workflowId write through the signed-in dashboard", async ({ workflowId, type }) => {
    const fixture = await startAdmissionFixture();
    let runId: string | undefined;
    try {
      const descriptor = CHILD_ONLY_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor;
      assert.ok(descriptor);
      const parked = parkWrite(fixture, descriptor, workflowId === "onbase" ? "onbase" : "ucpath");
      runId = parked.run.envelope.runId;
      const { authority } = fixture.context.database;
      const request = resolutionCommand(parked, type);
      const response = await fixture.post("commands", request);
      const result: unknown = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(CommandResultSchema.parse(result).state, "applied");
      const resumed = authority.runs.get(request.target.runId);
      assert.equal(resumed?.lifecycle.state, "queued");
      assert.equal(resumed?.envelope.startAt, parked.nodeId);
      const intent = authority.writeIntents.get(parked.intent.writeIntentId);
      assert.ok(intent?.status === "parked");
      assert.equal(intent.recheck?.commandId, request.commandId);
      assert.equal(intent.generation, parked.intent.generation);
      assert.deepEqual(authority.writeAttempts.get(parked.attempt.writeAttemptId), parked.attempt);
    } finally {
      try { if (runId !== undefined) recoverUnstartedRecheck(fixture, runId); }
      finally { await fixture.close(); }
    }
  },
);

it("refuses parked-write commands for an unregistered stored workflow", async () => {
  const fixture = await startAdmissionFixture();
  try {
    const parked = parkWrite(fixture, writeFixtureDescriptor, "ucpath");
    for (const type of RESOLUTIONS) {
      const response = await fixture.post("commands", resolutionCommand(parked, type));
      const result = CommandResultSchema.parse(await response.json());
      assert.equal(response.status, 422);
      assert.ok(result.state === "rejected" && result.code === "target-not-found");
    }
    const { authority } = fixture.context.database;
    assert.deepEqual(authority.runs.get(parked.run.envelope.runId), parked.run);
    assert.deepEqual(authority.writeIntents.get(parked.intent.writeIntentId), parked.intent);
    assert.equal(fixture.spawns(), 0);
  } finally { await fixture.close(); }
});

it.each(WORKFLOWS)("refuses direct Start planning for %s", async workflowId => {
  const fixture = await startAdmissionFixture();
  try {
    const response = await fixture.post("start-plans", { workflowId, submissions: [{}], dryRun: true });
    const result = WireErrorSchema.parse(await response.json());
    assert.equal(response.status, 404);
    assert.equal(result.code, "TARGET_NOT_FOUND");
    assert.match(result.message, /workflow is not registered/);
    assert.deepEqual(fixture.context.database.authority.runs.listByWorkflow(workflowId), []);
    assert.equal(fixture.spawns(), 0);
  } finally { await fixture.close(); }
});
