import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { readDelegationEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { childRetriedGateModules as workflows } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { replaceOcrAuditRead } from "../../../support/helpers/backend/ocr-proof-reads.js";

const world = createDelegationExecutionWorld(workflows);
afterEach(world.cleanup);

it("finishes a Retry replacement after its gate is answered and refuses its start without that answer's proof", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail");
  const { authority } = f.database;
  const parentRunId = f.run.envelope.runId;
  const command = () => ({ commandId: randomUUID(), source: "dashboard", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString() });
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const [failed] = authority.runs.listChildren(parentRunId);
  assert.ok(failed);
  assert.equal(f.execution.kernel.execute({ ...command(), family: "run", type: "retry",
    target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state, "applied");

  const stepped = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(stepped.outcome.state, "parked-gate");
  const { runId } = stepped.run.envelope;
  const parked = authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-gate");
  assert.equal(parked.envelope.retryOf, failed.envelope.runId);
  const gate = descriptorRuntimeNodes(workflows.leaf.descriptor).find(node => node.kind === "gate");
  assert.ok(gate?.kind === "gate");
  const approval = { ...command(), family: "gate", type: "resolve-gate",
    target: { runId, expectedVersion: parked.version, gateId: parked.lifecycle.gateId },
    payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } };
  assert.equal(f.execution.kernel.execute(approval).state, "applied");
  assert.notEqual(authority.runs.get(runId)?.envelope.startAt, undefined);

  const { run: root } = await f.execution.execute(f.run, world.SIGNAL);
  assert.ok(root?.lifecycle.state === "terminal" && root.lifecycle.outcome === "done", JSON.stringify(root?.lifecycle));
  assert.equal(readDelegationEvidence(authority, parentRunId, "child").children[0]?.run.envelope.runId, runId);

  const withGates = (listByRun: typeof authority.gateResults.listByRun) => ({ ...authority, gateResults: { ...authority.gateResults, listByRun } });
  assert.throws(() => readDelegationEvidence(withGates(() => []), parentRunId, "child"), /delegation-retry-options-mismatch/u);
  assert.throws(() => readDelegationEvidence(withGates(id => authority.gateResults.listByRun(id)
    .map(row => ({ ...row, runId: failed.envelope.runId }))), parentRunId, "child"), /delegation-gate-resume-authority-unavailable/u);
  assert.throws(() => readDelegationEvidence(replaceOcrAuditRead(authority, approval.commandId, undefined), parentRunId, "child"),
    /delegation-gate-resume-authority-unavailable/u);
});
