import assert from "node:assert/strict";
import { it } from "vitest";
import { handOver, isHeading, replyBlocks, replyText, splitProposal } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantReplyPartsSchema, type AssistantInline } from "../../../../src/models/dashboard/assistant.js";
import { RunIdSchema, type RunId } from "../../../../src/rules/identity/ids.js";

const RUN = RunIdSchema.parse("00000000-0000-4000-8000-000000000041"), OTHER = RunIdSchema.parse("00000000-0000-4000-8000-000000000042");
const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const text = (...runs: AssistantInline[]) => ({ kind: "text" as const, runs });
const session = (runId: RunId, label: string) => ({ kind: "session" as const, runId, label, meta: "Person Lookup" });
const plan = (...states: string[]) => AssistantReplyPartsSchema.parse([{ kind: "plan", steps: states.map(state => ({ state, runs: [plain(`Step ${state}`)] })) }])[0];

it("copies every cell of a table with its column name and a run by its name", () => {
  assert.equal(replyText([{ kind: "bullets", items: [[plain("Person: Sample, Avery · Step: Submit")], [plain("Person: Vega, Morgan · Step: Verify")]] }, session(RUN, "Rivera, Alex")]),
    "Person: Sample, Avery · Step: Submit\nPerson: Vega, Morgan · Step: Verify\nRivera, Alex");
});

it("treats only fully bold text as a heading", () => {
  assert.equal(isHeading(text(bold("Next steps"))), true);
  assert.equal(isHeading(text(bold("Avery Sample"), plain(" is active."))), false);
});

it("puts runs started in a row together", () => {
  const first = session(RUN, "Sample, Avery"), second = session(OTHER, "Vega, Morgan"), said = text(plain("Done."));
  assert.deepEqual(replyBlocks([first, second, said]), [{ kind: "runs", parts: [first, second] }, { kind: "said", parts: [said] }]);
});

it.each([
  { name: "a plan that still works", parts: [plan("done", "running", "pending")], said: [] },
  { name: "a finished plan with nothing after it", parts: [plan("done", "done")], said: [text(plain("Done."))] },
  { name: "a finished plan with a result", parts: [plan("done"), text(plain("1 found."))], said: [text(plain("1 found."))] },
  { name: "a stopped plan", parts: [plan("done", "failed", "skipped"), text(plain("Stopped."))], said: [text(plain("Stopped at Step failed."))] },
])("says $name without a step list", ({ parts, said }) => {
  assert.deepEqual(splitProposal(parts, undefined).before, said);
});

it("lists the steps of a plan only while they wait for a yes", () => {
  const ask = text(plain("Reply yes to approve these steps.")), parts = [plan("waiting-for-yes", "pending"), ask];
  assert.deepEqual(splitProposal(parts, { from: 0, state: "open" }),
    { before: [], said: [{ kind: "bullets", start: 1, items: [[plain("Step waiting-for-yes")], [plain("Step pending")]] }], request: ask, placed: new Map() });
  assert.deepEqual(splitProposal(parts, { from: 0, state: "superseded" }).said, [ask]);
});

it("hands the started runs over and keeps every other word", () => {
  const run = session(RUN, "Sample, Avery"), note = text(plain("Not done: Vega, Morgan"));
  assert.deepEqual(handOver([run]), { started: { runs: [run], whole: true }, rest: [] });
  assert.deepEqual(handOver([run, note]), { started: { runs: [run], whole: false }, rest: [note] });
  assert.equal(handOver([note]), undefined);
});
