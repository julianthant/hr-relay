// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_LAST_DAY_WORKED, COMPOSITION_SEPARATION_DATE } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const feed = () => document.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const typedRows = () => [...feed()?.querySelectorAll<HTMLElement>("[data-log-field]") ?? []].filter(row => row.textContent?.includes("Typed by hand"));

describe("the logs of a separation started with typed timecard dates", () => {
  it("open the timecard step with the typed dates and name them on the step that uses them", async () => {
    const relay = await world.open();
    relay.ucpath.startWithNoTransactions();
    const runId = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
      dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
      selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
    });
    await relay.ends(runId, "done");
    await relay.show(runId);
    await relay.waitFor(() => typedRows().length > 0 ? true : undefined, "the typed dates");
    const rows = typedRows().map(row => row.textContent ?? "");
    assert.ok(rows.length >= 2, rows.join("\n"));
    assert.ok(rows[0].includes("Last day worked") && rows[0].includes(COMPOSITION_LAST_DAY_WORKED), rows[0]);
    assert.ok(rows[1].includes("Separation date") && rows[1].includes(COMPOSITION_SEPARATION_DATE), rows[1]);

    const text = feed()?.textContent ?? "";
    const inOrder = ["Operator-entered values", "Skipped · Manual values", "Automatic reading replaced with operator-entered values.",
      "Uses values typed by hand: Last day worked, Separation date"].map(line => text.indexOf(line));
    assert.ok(inOrder.every((at, index) => at > (inOrder[index - 1] ?? -1)), `${inOrder.join(", ")} in ${text}`);
    assert.doesNotMatch(text, /Done outside Relay/u);
    for (const label of ["Timecard Search", "Timecard", "Reconciled Dates"]) {
      const stage = feed()?.querySelector(`[role="group"][aria-label="${label}"] dt`);
      assert.equal(stage?.textContent, `${label}Manual values`);
    }
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
