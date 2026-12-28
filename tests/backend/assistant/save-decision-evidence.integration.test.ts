import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { z } from "zod";
import { readSaveDecisionBinding } from "../../../src/backend/assistant/save-decision-evidence.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { AssistantHistoryResultSchema, AssistantM1RespondEnvelopeSchema } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { buildRunResult } from "../../../src/backend/runs/lifecycle/run-result.js";
import type { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { UcpathCheckInput, UcpathCheckResult } from "../../../src/models/workflows/ucpath-check/input.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { ucpathCheckWorkflow } from "../../../src/workflows/ucpath-check/workflow.js";
import { testAdmittedWorker } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { descriptorRuntimeNodes, workflowTerminalResultExecution } from "../../../src/workflow-kit/workflow.js";
import { taskImplFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../support/helpers/admission-fixture.js";
import { AssistantTransportRequestSchema, clientDoor, withServedAssistant } from "../../support/helpers/backend/served-assistant.js";
import { completedResponseStream } from "../../support/helpers/chatgpt-response-stream.js";
import { registeredModule, separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import { COMPOSITION_EID, COMPOSITION_RECEIPT } from "../../support/helpers/separations-composition-fixtures.js";
import { parkedSaveFixture, retainSelection, seedParkedSave } from "./scenarios/save-decision-authority.js";
import { seedTerminationDependencies } from "../../support/fixtures/integration/separations-run-fixtures.js";

it("binds only a unique authenticated operator selection on the parked attempt", async () => {
  const clock = manualClock(new Date("2026-10-12T12:00:00.000Z"));
  const fixture = await openBoundDatabaseFixture("assistant-save-decision", clock);
  try {
    const { database, path } = fixture, { authority } = database, at = clock.now().toISOString();
    const active = authority.runtimeConfig.get() ?? authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const config = { configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint };
    const parked = seedParkedSave(database, path, parkedSaveFixture(at, { config }));
    const { run, intent } = parked;
    const read = () => database.withAuthorityReadSnapshot(() => readSaveDecisionBinding(authority, run, separationsDescriptor));
    assert.equal(read(), "unbound");
    retainSelection(authority, parked, "T9000001", { writeAttemptId: randomUUID() });
    retainSelection(authority, parked, "T9000002", { source: "dashboard" });
    retainSelection(authority, parked, "T9000003", { rejected: true });
    assert.equal(read(), "unbound");
    seedTerminationDependencies(authority, run, "matching");
    retainSelection(authority, parked, COMPOSITION_RECEIPT);
    const bound = read();
    assert.ok(typeof bound !== "string");
    assert.deepEqual(bound.input, { emplId: COMPOSITION_EID, transactionNumber: COMPOSITION_RECEIPT });
    assert.equal(bound.target.writeAttemptId, intent.currentAttemptId);
    retainSelection(authority, parked, "T9000004");
    assert.equal(read(), "conflict");
    const recheck = retainSelection(authority, parked, COMPOSITION_RECEIPT, { current: true });
    assert.throws(read, /ASSISTANT_SAVE_SELECTION_PARK_MISMATCH/u);
    authority.writeIntents.requestRecheck({ writeIntentId: intent.writeIntentId, generation: intent.generation, expectedVersion: intent.version, recheck });
    assert.equal(read(), "ineligible");

    const otherTask = seedParkedSave(database, path, parkedSaveFixture(at, { taskId: "ucpath/delete-pending-terminations", config }));
    assert.equal(readSaveDecisionBinding(authority, otherTask.run, separationsDescriptor), "ineligible");
  } finally {
    await fixture.close();
  }
});

function finishedCheck(database: AuthorityDatabase, path: string, parked: RunRecord, status: "Pending" | "Error" | "Pushed Back") {
  const { descriptor } = registeredModule(ucpathCheckWorkflow);
  const at = parked.updatedAt;
  const clock = manualClock(new Date(at));
  const { workerId } = testAdmittedWorker(database, clock, { path, workflow: descriptor.id, poolIndex: 1, browserSystems: ["ucpath"] });
  const input = UcpathCheckInput.parse({ checkKind: "transaction", emplId: COMPOSITION_EID, transactionNumber: COMPOSITION_RECEIPT });
  const value = UcpathCheckResult.parse({ state: status === "Pending" ? "saved" : "not-saved", status, savedDate: "10/12/26 9:12:34.123456AM" });
  const runId = randomUUID();
  const envelope = { ...parked.envelope, runId, itemId: randomUUID(), traceId: `uc-100000-${runId.slice(0, 4)}`,
    workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    resolvedInstance: { ucpath: "prod" }, enqueuedAt: at };
  const queued = RunRecordSchema.parse({ ...parked, envelope, createdAt: at, updatedAt: at, version: 1, claimGeneration: 0,
    input: { raw: input, ingressSchemaHash: deriveSchemaHash(UcpathCheckInput, "input"),
      parsed: { schemaHash: deriveSchemaHash(UcpathCheckInput, "output"), value: input, protectedBindings: [] } },
    lifecycle: { state: "queued" } });
  return database.withAuthorityTransaction(repositories => {
    assert.equal(repositories.runs.enqueue(queued).state, "inserted");
    const claimed = repositories.runs.claimNext({ workflow: descriptor.id, workerId, now: at });
    assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === runId);
    const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
    const validating = repositories.runs.transition({ runId, claim, expectedVersion: claimed.run.version, now: at,
      lifecycle: { ...claimed.run.lifecycle, state: "validating" } });
    assert.equal(validating.state, "applied");
    const running = repositories.runs.transition({ runId, claim, expectedVersion: validating.run.version, now: at,
      lifecycle: { ...validating.run.lifecycle, state: "running" } });
    assert.equal(running.state, "applied");
    const nodes = descriptorRuntimeNodes(descriptor);
    const evidence = workflowTerminalResultExecution(descriptor).dependsOn.map(nodeId => {
      if (nodeId !== "read-transaction") return { state: "not-run", nodeId, reason: "condition-false" };
      const node = nodes.find(candidate => candidate.id === nodeId);
      assert.ok(node?.kind === "task");
      const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: descriptor.id, runId, nodeId,
        itemId: envelope.itemId, attempt: envelope.attempt, claimGeneration: claim.claimGeneration,
        descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
        implFingerprint: taskImplFingerprint(node.uses), writtenAt: at,
        output: { schemaHash: deriveSchemaHash(node.uses.output, "output"), value: node.uses.output.parse(value) },
        provenance: Object.keys(value).map(path => ({ path, source: "live", observedAt: at, originalObservedAt: at })),
      });
      repositories.runCheckpoints.insert(checkpoint);
      return { state: "resolved", nodeId, checkpoint };
    });
    const built = buildRunResult(descriptor, running.run, evidence, { clock });
    const settled = database.runLifecycle.terminalizeSuccess({ result: built.record, authorization: {
      kind: "done", runId, workflowId: descriptor.id, attempt: envelope.attempt, descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint, expectedVersion: running.run.version, claim, authorizedAt: at,
      resultDigest: built.record.resultDigest,
    } }, built.authorization);
    assert.equal(settled.state, "applied");
    assert.ok(settled.run.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "done");
    return { run: settled.run, proof: built.record };
  });
}

it.each(["Pending", "Error", "Pushed Back"] as const)("serves the save decision reply for a %s UCPath check", async status => {
  await withServedAssistant(async ({ context, profile, origin, transport, clock }) => {
    const { database } = context, at = clock.now().toISOString();
    const active = database.authority.runtimeConfig.get();
    assert.ok(active);
    const parked = seedParkedSave(database, profile.path, parkedSaveFixture(at, {
      config: { configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint },
    }));
    seedTerminationDependencies(database.authority, parked.run, "matching");
    retainSelection(database.authority, parked, COMPOSITION_RECEIPT);
    const check = finishedCheck(database, profile.path, parked.run, status);
    const door = clientDoor(createDashboardClient({ baseUrl: origin }));
    const conversationId = randomUUID();
    assert.equal(AssistantHistoryResultSchema.parse(await door.history({ operation: "create", conversationId, title: "Save evidence" })).state, "saved");
    let calls = 0;
    transport.setResponse(init => {
      assert.ok(typeof init.body === "string");
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      for (const privateValue of [parked.run.envelope.runId, check.run.envelope.runId, COMPOSITION_RECEIPT])
        assert.ok(!init.body.includes(privateValue));
      const selected = /selected the run (\[\[R1\.g\d+\]\])/u.exec(init.body)?.[1];
      assert.ok(selected);
      const call = (name: string, args: object) => [{ type: "function_call", namespace: "relay", name,
        call_id: String(++calls), arguments: JSON.stringify(args), status: "completed" }];
      let output: ReturnType<typeof call>;
      if (calls === 0) output = call("find_runs", { workflow: "ucpath-check", status: null, day: null, limit: 1 });
      else {
        assert.equal(calls, 1);
        const previous = request.input.at(-1);
        assert.ok(previous !== undefined && "type" in previous && previous.type === "function_call_output");
        const { runs: [checkRef] } = z.object({ runs: z.array(z.object({ run: z.string() })).length(1) }).parse(JSON.parse(previous.output));
        assert.ok(checkRef);
        output = call("propose_run_action", { run: selected, action: "answer-save", check: checkRef.run });
      }
      return new Response(completedResponseStream(output, request.model, `save_evidence_${String(calls)}`),
        { headers: { "content-type": "text/event-stream" } });
    });
    const result = AssistantM1RespondEnvelopeSchema.parse(await door.respond({ conversationId, expectedRevision: 1, messageId: randomUUID(),
      message: "Did this record save in UCPath?", subjectRef: `run_${parked.run.envelope.runId}_${String(parked.run.version)}` }));
    assert.ok(result.kind === "result" && result.result.state === "answered", JSON.stringify(result));
    assert.equal(calls, 2);
    const proposal = database.authority.assistantProposals.open(conversationId);
    assert.equal(database.authority.writeIntents.get(parked.intent.writeIntentId)?.status, "parked");
    if (status !== "Pending") {
      assert.deepEqual(result.result.reply.parts, [{ kind: "bullets", items: [[
        { kind: "plain", text: "The UCPath check conflicts with the waiting record. I left the decision unanswered." },
      ]] }]);
      assert.equal(proposal, undefined);
      return;
    }
    assert.deepEqual(result.result.reply.parts, [{ kind: "bullets", items: [
      [{ kind: "plain", text: `UCPath shows ${COMPOSITION_RECEIPT} saved 10/12. ` },
        { kind: "link", label: "Check in UCPath", target: { kind: "run", runId: check.run.envelope.runId, day: "2026-10-12", section: "logs" } }],
    ] }, { kind: "text", runs: [{ kind: "plain", text: "Reply yes to answer ‘Saved in UCPath’." }] }]);
    const operation = proposal?.snapshot.rows[0]?.operation;
    assert.ok(operation?.kind === "run-action" && operation.action === "recheck-write");
    assert.equal(operation.check.resultDigest, check.proof.resultDigest);
  });
});
