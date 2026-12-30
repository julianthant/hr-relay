// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it("keeps the Oath preview boundary after cancelling a missing PDF and reopening Start", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  await relay.importSpreadsheet({ name: "Oath roster", sheet: "People", fields: ["eid", "fullName"], rows: [["10800001", "Example, Robin"]] });
  const dialog = () => document.querySelector('[role="dialog"]');
  await relay.client.readProfileSession();
  for (const attempt of ["first opening", "after reopening"]) {
    await relay.show();
    await relay.press(() => document, /^Start run$/u);
    await relay.press(dialog, /^Oath Upload$/u);
    const input = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="file"]'), attempt);
    assert.equal(input.files?.length, 0);
    const { workflows } = await relay.client.bootstrap();
    const upload = workflows.find(workflow => workflow.id === "oath-upload");
    assert.ok(upload);
    assert.deepEqual(upload.start.launchModes, { state: "preview-only", supportsDryRun: true,
      reason: "Oath Upload requires a dry run", stopPoint: "Stops before signer Save and inquiry submission" });
    assert.equal(upload.start.liveHold, "Oath Upload requires a dry run");
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "Start to close");
    assert.deepEqual(relay.stored.runs(), []);
  }
  const request = { workflowId: "oath-upload", dryRun: false, browserMode: "headless", captureBrowserScreenshots: false, submissions: [{}] };
  const refusal = { status: 409, code: "PREFLIGHT_BLOCKED", message: "Oath Upload requires a dry run" };
  await assert.rejects(relay.client.submitStartPlan(request), refusal);
  const rerunSource = { runId: randomUUID(), expectedVersion: 1, intent: "rerun", selectedStepKeys: ["inquiry"] };
  await assert.rejects(relay.client.submitStartPlan({ ...request, rerunSource }), refusal);
  assert.deepEqual(relay.stored.startOutcomes(), []);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
});
