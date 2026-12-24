// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const previews = () => [...feed()?.querySelectorAll<HTMLElement>('[role="region"][aria-label="Full dry-run preview"]') ?? []];
const heading = () => logs()?.querySelector("header h2")?.textContent;
const queueTitle = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"] [data-demo-row-title]`);

async function dryRunSeparation(relay: Awaited<ReturnType<typeof world.open>>) {
  return relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
}

describe("the logs of a separations dry run", () => {
  it("end with what the run filled in and never submitted", async () => {
    const relay = await world.open();
    const before = relay.ucpath.transactions();
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    await relay.show(runId);
    const preview = await relay.waitFor(() => previews().at(0), "the dry-run result");
    assert.equal(previews().length, 1);
    const text = preview.textContent ?? "";
    const [exercised = 0, applicable = 0] = (/(\d+) of (\d+) steps exercised/u.exec(text) ?? []).slice(1).map(Number);
    assert.ok(exercised >= 3, text);
    assert.equal(text.match(/Unavailable/gu)?.length ?? 0, applicable - exercised, "every stage that needs a real submit says so");
    assert.equal(text.match(/Not clicked/gu)?.length, 3, text);
    assert.ok(preview.querySelector('[aria-label="Dry-run sample"]'), "a made-up transaction number is marked as a sample");
    assert.match(text, /Filled, verified and captured without submitting\./u);
    const lastTime = [...feed()?.querySelectorAll("time") ?? []].at(-1);
    assert.ok(lastTime);
    assert.equal(lastTime.compareDocumentPosition(preview), Node.DOCUMENT_POSITION_FOLLOWING, "the result comes after the last step");
    assert.deepEqual(relay.ucpath.clicks(), []);
    assert.deepEqual(relay.ucpath.transactions(), before);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("show no result when it failed, and keep the name the operator gives the run", async () => {
    const relay = await world.open();
    relay.breakUcpath();
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "failed");
    await relay.show(runId);
    await relay.waitFor(() => logs()?.querySelector('[data-decision-state="failed"]'), "the failure card");
    assert.deepEqual(previews(), []);
    assert.doesNotMatch(document.body.textContent ?? "", /preview unavailable|did not complete/iu);

    const title = await relay.waitFor(() => queueTitle(runId), "the run in the Queue");
    assert.notEqual(title.textContent, "April contacts");
    await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await relay.type(() => document, "Run name", "April contacts");
    const field = await relay.waitFor(() => document.querySelector('input[aria-label="Run name"]'), "the name field");
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await relay.waitFor(() => heading() === "April contacts" ? true : undefined, "the new name in the logs");
    await relay.show(runId);
    await relay.waitFor(() => heading() === "April contacts" && queueTitle(runId)?.textContent === "April contacts" ? true : undefined, "the stored name after reopening");
    assert.equal(relay.stored.runs().length, 1);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
