import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { buildRunSection } from "../../../../../src/backend/runs/queries/run-detail.js";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import { createOnboardingRunWorld, operatorRunDetail } from "../../../../support/helpers/backend/onboarding-run-world.js";
import { fakeI9Page, i9SearchRow } from "../../../../support/helpers/browser/fake-i9-page.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

async function replaceFailure(successorFails: boolean) {
  let reads = 0;
  const h = await world.executionFixture(false, {
    match: "unique", selectedRow: true, dryRun: true, readSigner: input => {
      const rows = ++reads === 1 || successorFails ? [i9SearchRow({ ...input, nextAction: "Purge" })] : [];
      return createI9Driver(() => undefined, fakeI9Page({ rows }).page).readSection2Signer(input);
    },
  });
  const root = h.start(), signal = new AbortController().signal;
  await h.rawExecution.execute(root, signal);
  await h.rawExecution.execute(root, signal);
  const failure = (runId: string) => {
    const section = buildRunSection(operatorRunDetail(h), runId, "failure");
    assert.ok(section.section === "failure" && section.payload.state === "available");
    return section.payload.value;
  };
  const original = failure(root.envelope.runId);
  const retry = original.retry;
  assert.ok(retry?.kind === "command" && retry.command === "retry");
  const { expectedVersion } = retry;
  function retryCommand() {
    return { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
      source: "run-detail", family: "run", type: "retry",
      target: { runId: root.envelope.runId, expectedVersion } };
  }
  assert.equal(h.rawExecution.kernel.execute(retryCommand()).state, "applied");
  const { runs } = h.database.authority;
  const successor = runs.listByWorkflow(h.descriptor.id).find(run => run.envelope.retryOf === root.envelope.runId);
  assert.ok(successor);
  await h.execution.execute(successor, signal);
  if (successorFails) await h.rawExecution.execute(successor, signal);
  const settled = runs.get(successor.envelope.runId);
  assert.ok(settled?.lifecycle.state === "terminal");
  assert.equal(settled.lifecycle.outcome, successorFails ? "failed" : "done");
  assert.deepEqual(h.database.custody.readProfileResourceCustody().writeIntents, []);
  assert.equal(runs.get(root.envelope.runId)?.version, retry.expectedVersion);
  return { h, root, settled, original, failure, retryCommand };
}

it.each([false, true])("keeps the prior parent failure visible without Retry after successor settlement (fails: %s)", async successorFails => {
  const { root, settled, original, failure } = await replaceFailure(successorFails);
  const historical = failure(root.envelope.runId);
  assert.equal(original.display?.observation, "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
  assert.deepEqual(historical.display, original.display);
  assert.equal(historical.retry, undefined);
  if (successorFails) assert.equal(failure(settled.envelope.runId).retry?.expectedVersion, settled.version);
});

it("refuses native Retry with the original parent version after the Onboarding successor fails", async () => {
  const { h, retryCommand } = await replaceFailure(true);
  const { runs, commandAudits } = h.database.authority;
  const before = runs.listByWorkflow(h.descriptor.id);
  const command = retryCommand();
  const result = h.rawExecution.kernel.execute(command);
  assert.ok(result.state === "rejected");
  assert.equal(result.code, "invalid-state");
  assert.deepEqual(commandAudits.findByCommand(command.commandId)?.result, result);
  assert.deepEqual(runs.listByWorkflow(h.descriptor.id), before);
});
