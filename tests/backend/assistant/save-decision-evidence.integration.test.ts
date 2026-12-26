import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { z } from "zod";
import { readSaveDecisionBinding } from "../../../src/backend/assistant/save-decision-evidence.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { AssistantHistoryResultSchema, AssistantM1RespondEnvelopeSchema } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { RunResultRecordSchema, deriveRunResultDigest, deriveTerminalDependencyDigest } from "../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { UcpathCheckInput, UcpathCheckResult } from "../../../src/models/workflows/ucpath-check/input.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { ucpathCheckWorkflow } from "../../../src/workflows/ucpath-check/workflow.js";
import { seedSeparationsRunAuthority } from "../../support/fixtures/integration/separations-run-fixtures.js";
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
    const parked = parkedSaveFixture(at, { config }), { run, intent } = parked;
    seedParkedSave(database, path, parked);
    const read = () => database.withAuthorityReadSnapshot(() => readSaveDecisionBinding(authority, run, separationsDescriptor));
    assert.equal(read(), "unbound");
    retainSelection(authority, parked, "T9000001", { writeAttemptId: randomUUID() });
    retainSelection(authority, parked, "T9000002", { source: "dashboard" });
    retainSelection(authority, parked, "T9000003", { rejected: true });
    assert.equal(read(), "unbound");
    seedTerminationDependencies(authority, run, "matching", path);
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

    const otherTask = parkedSaveFixture(at, { taskId: "ucpath/delete-pending-terminations", config });
    seedParkedSave(database, path, otherTask);
    assert.equal(readSaveDecisionBinding(authority, otherTask.run, separationsDescriptor), "ineligible");
  } finally {
    await fixture.close();
  }
});

function finishedCheck(parked: RunRecord, at: string, status: "Pending" | "Error" | "Pushed Back") {
  const { descriptor } = registeredModule(ucpathCheckWorkflow);
  const input = UcpathCheckInput.parse({ checkKind: "transaction", emplId: COMPOSITION_EID, transactionNumber: COMPOSITION_RECEIPT });
  const result = { schemaHash: deriveSchemaHash(UcpathCheckResult, "output"),
    value: UcpathCheckResult.parse({ state: status === "Pending" ? "saved" : "not-saved", status, savedDate: "10/12/26 9:12:34.123456AM" }) };
  const runId = randomUUID();
  const envelope = { ...parked.envelope, runId, itemId: randomUUID(), traceId: `uc-100000-${runId.slice(0, 4)}`,
    workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    resolvedInstance: { ucpath: "prod" }, enqueuedAt: at };
  const proof = RunResultRecordSchema.parse({ runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint, configFingerprint: envelope.configFingerprint,
    configSnapshotId: envelope.configSnapshotId, resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: at });
  const run = RunRecordSchema.parse({ ...parked, envelope, createdAt: at, updatedAt: at, version: 2, claimGeneration: 1,
    input: { raw: input, ingressSchemaHash: deriveSchemaHash(UcpathCheckInput, "input"),
      parsed: { schemaHash: deriveSchemaHash(UcpathCheckInput, "output"), value: input, protectedBindings: [] } },
    lifecycle: { state: "terminal", outcome: "done", endedAt: at },
    completion: { schemaVersion: 1, kind: "done", expectedVersion: 1, claim: { workerId: "fixture-worker", claimGeneration: 1 },
      authorizedAt: at, resultDigest: proof.resultDigest } });
  return { run, proof };
}

it.each(["Pending", "Error", "Pushed Back"] as const)("serves the save decision reply for a %s UCPath check", async status => {
  await withServedAssistant(async ({ context, profile, origin, transport, clock }) => {
    const { database } = context, at = clock.now().toISOString();
    const active = database.authority.runtimeConfig.get();
    assert.ok(active);
    const parked = parkedSaveFixture(at, { config: { configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint } });
    const check = finishedCheck(parked.run, at, status);
    seedParkedSave(database, profile.path, parked);
    seedTerminationDependencies(database.authority, parked.run, "matching", profile.path);
    retainSelection(database.authority, parked, COMPOSITION_RECEIPT);
    seedSeparationsRunAuthority(database, profile.path, check.run, check.proof);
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
