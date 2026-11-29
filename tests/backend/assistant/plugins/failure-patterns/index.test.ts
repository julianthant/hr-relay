import assert from "node:assert/strict";
import { it } from "vitest";
import { failurePatternsPlugin, failurePatternReply } from "../../../../../src/backend/assistant/plugins/failure-patterns/index.js";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { operatorFailureSentence } from "../../../../../src/models/failures/error-catalog.js";
import { failurePatternResult } from "../../../../../src/backend/runs/queries/failure-patterns.js";

const RUN_ID = "00000000-0000-4000-8000-000000000021";
const workflow = "separations";
const day = "2026-10-11";
const inputs = { workflow, range: 7 };

function context() {
  return { signal: new AbortController().signal, references: createAssistantReferenceTable(1), actorId: "local-operator",
    conversationId: "test", operatorText: "Why are Separations failing this week?", assertCurrent() {}, assertRetainedCurrent() {} };
}

it("gives the model catalog reasons and opaque references and gives the operator failure links", async () => {
  const ctx = context();
  const [tool] = failurePatternsPlugin(async (input, signal) => {
    assert.deepEqual(input, inputs);
    assert.equal(signal, ctx.signal);
    return failurePatternResult.parse({ groups: [{
      workflow, workflowLabel: "Separations", step: "Submit termination", code: "UNEXPECTED_PAGE_STATE", dryRun: false, count: 1,
      runs: [{ runId: RUN_ID, day, number: 21, version: 5 }],
    }], live: 1, dry: 0, more: false });
  }, id => id === workflow).tools;
  assert.ok(tool?.kind === "read");
  const reason = operatorFailureSentence("UNEXPECTED_PAGE_STATE");
  assert.deepEqual(await tool.invoke(inputs, ctx), { groups: [{
    workflow, workflowLabel: "Separations", step: "Submit termination", code: "UNEXPECTED_PAGE_STATE", reason, dryRun: false, count: 1,
    runs: ["[[R1.g1]]"],
  }], live: 1, dry: 0, more: false });
  assert.deepEqual(failurePatternReply(ctx)?.parts, [
    { kind: "text", runs: [{ kind: "plain", text: "In the last 7 days, " }, { kind: "bold", text: "1 run failed" }, { kind: "plain", text: ", by step and reason:" }] },
    { kind: "bullets", items: [[{ kind: "bold", text: "Submit termination" }, { kind: "plain", text: ` · ${reason} · 1 run — ` },
      { kind: "link", label: "Run 21", target: { kind: "run", runId: RUN_ID, day, section: "failure" } }]] },
  ]);
});

it("reports an empty range in one plain sentence", async () => {
  const ctx = context();
  const [tool] = failurePatternsPlugin(async () => ({ groups: [], live: 0, dry: 0, more: false }), id => id === workflow).tools;
  assert.ok(tool?.kind === "read");
  await tool.invoke({ workflow, range: "today" }, ctx);
  assert.deepEqual(failurePatternReply(ctx)?.parts, [{ kind: "text", runs: [{ kind: "plain", text: "Nothing failed today." }] }]);
  assert.throws(() => tool.parameters.parse({ workflow: null, range: 14 }));
  assert.throws(() => tool.parameters.parse({ range: 7 }));
});

it("refuses an unknown workflow before reading failure patterns", async () => {
  const ctx = context();
  const [tool] = failurePatternsPlugin(async () => { assert.fail("unknown workflow reached the read lane"); }, id => id === workflow).tools;
  assert.ok(tool?.kind === "read");
  await assert.rejects(() => tool.invoke({ workflow: "separation", range: 7 }, ctx),
    (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_UNAVAILABLE");
  assert.equal(failurePatternReply(ctx), undefined);
});
