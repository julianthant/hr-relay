// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { parentRun, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, render } = queueSectionsHost();

it("keeps one icon beside the name for a linked run and a parent run together, and names the parent alone", async () => {
  const linked = { runId: uuid(91), workflowId: "sections-fixture", label: "OCR", partitionDay: "2026-08-03", status: "running", panelKind: "run" };
  const parent = parentRun(90, "August", "running", "Review");
  await render([run(1, "Ann", "queued", { parent }), run(2, "Ben", "running", { parent, linkedRuns: [linked] })]);
  const labels = [1, 2].map(index => [...host.querySelectorAll(`[data-demo-row-id="${uuid(index)}"] [data-demo-row-link]`)].map(icon => icon.getAttribute("aria-label")));
  assert.deepEqual(labels, [["Open parent run August, running"], ["Open one of 2 linked runs"]]);
});
