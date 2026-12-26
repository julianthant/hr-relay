// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { WORKFLOW_SOURCES, workflowComposition } from "../../../../../src/dashboard/app/workflow-sources.js";
import { ELECTION_FIELDS, ELECTION_ROSTER_ID } from "../../../../../src/models/workflows/kronos-pay-rule/election.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const workflow = "kronos-pay-rule";
const world = createRunJourneyWorld(() => workflowComposition({ ...WORKFLOW_SOURCES, [workflow]: "served" }));
afterEach(world.cleanup, 60_000);
const logs = () => document.querySelector('[aria-label="Selected run logs"]');
const question = () => logs()?.querySelector('form[aria-label="Did the pay rule save in New Kronos?"]') ?? null;

async function election(emplId: string) {
  const relay = await world.open("pay-rule-journey");
  const sheet = await relay.importSpreadsheet({ name: "Overtime elections", sheet: "July", fields: ELECTION_FIELDS,
    rows: [[emplId, "Example, Alex", "SX", "SX-8-CT-30", "CT", "CASH", ""]] });
  const start = (dryRun: boolean) => relay.start(workflow, { emplId }, {
    dryRun, workbookReferences: [{ ...sheet, typeId: ELECTION_ROSTER_ID }],
  });
  return { ...relay, start };
}

it("shows the staged election in Logs and keeps a single Save across a second run", async () => {
  const relay = await election("10000001");
  const preview = await relay.start(true);
  await relay.ends(preview, "done");
  await relay.show(preview);
  const card = await relay.waitFor(() => logs()?.querySelector('[aria-label="Full dry-run preview"]'), "the staged rule");
  assert.match(card.textContent ?? "", /Not clicked/u);
  const row = await relay.queueRow(preview);
  const served = await relay.client.runSection(row.runId, "logs", { signal: AbortSignal.timeout(30_000) });
  assert.match(JSON.stringify(served), /Employee elected cash/u);
  assert.doesNotMatch(JSON.stringify(served), /Example, Alex|10000001/u);
  assert.doesNotMatch(logs()?.textContent ?? "", /Example, Alex|10000001/u);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  for (const run of [1, 2]) {
    const id = await relay.start(false);
    await relay.ends(id, "done");
    await relay.show(id);
    await relay.waitFor(() => logs()?.textContent?.includes("Update the pay rule") || undefined, "the pay rule step");
    assert.deepEqual(relay.stored.writes(), [{ task: "new-kronos/save-pay-rule", status: "committed", tries: 1 }], String(run));
    assert.equal(relay.stored.writeAttempts().length, 1);
  }
}, 180_000);

it("shows the wrong People record as failed without staging or saving", async () => {
  const relay = await election("10000002");
  const id = await relay.start(true);
  await relay.ends(id, "failed");
  await relay.show(id);
  await relay.waitFor(() => logs()?.querySelector('[data-decision-state="failed"]'), "the failed employee check");
  assert.equal(relay.stored.failures()[0]?.node, "rule-history");
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

it("keeps an unclear Save for the operator after reopening Logs and cancelling", async () => {
  const relay = await election("10000003");
  const id = await relay.start(false);
  await relay.waitingOnAnswer(id, "parked-write");
  await relay.show(id);
  await relay.waitFor(question, "the unclear Save");
  await relay.show(id);
  await relay.waitFor(question, "the same Save after reopening");
  assert.doesNotMatch(question()?.textContent ?? "", /save it again/iu);
  await relay.press(question, /^Cancel run$/u);
  await relay.ends(id, "cancelled");
  assert.deepEqual(relay.stored.writes(), [{ task: "new-kronos/save-pay-rule", status: "parked", tries: 1 }]);
  assert.equal(relay.stored.writeAttempts().length, 1);
}, 180_000);
