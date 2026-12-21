// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { historicalValidationSessions, LATER_INTAKE_CORRECTION } from "../../../support/fixtures/dashboard/fixture-intake-historical-confirmation.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

it.each(["Mapping", "Review"])("shows the saved exclusion reason beside the correction on %s before revalidation", async name => {
  const { corrected } = historicalValidationSessions();
  const { host, button, calls } = await mountIntakeWorkspace(corrected);

  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(element => element.textContent?.startsWith(name));
  assert.ok(tab);
  if (name === "Review") {
    await flush(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  }
  assert.equal(tab.getAttribute("aria-selected"), "true");
  const panelId = tab.getAttribute("aria-controls");
  assert.ok(panelId);
  const panel = document.getElementById(panelId);
  assert.ok(panel && host.contains(panel) && !panel.hidden);
  const exclusions = panel.querySelector('section[aria-label="Excluded rows"]');
  assert.ok(exclusions, `Missing saved exclusions on ${name}`);
  assert.ok([...exclusions.querySelectorAll("span")].some(row => row.textContent === "row 3 — Duplicate export line"));
  const corrections = panel.querySelector('section[aria-label="Corrected cells"]');
  assert.ok(corrections);
  assert.ok([...corrections.querySelectorAll("span")]
    .some(row => row.textContent === `row 2 · Employee ID (EID) → “${LATER_INTAKE_CORRECTION}”`));

  assert.equal(button("Validate").disabled, false);
  assert.equal(button("Start runs").disabled, true);
  assert.deepEqual(calls, []);
});
