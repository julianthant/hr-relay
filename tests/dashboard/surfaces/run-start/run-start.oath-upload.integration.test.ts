// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { chooseReference } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it("locks Oath Upload to a dry run before Start and refuses direct and rerun live plans", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  await relay.importSpreadsheet({ name: "Oath roster", sheet: "People", fields: ["eid", "fullName"], rows: [["10800001", "Example, Robin"]] });
  await relay.show();
  const dialog = () => document.querySelector('[role="dialog"]');
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^Oath Upload$/u);
  const input = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="file"]'), "PDF picker");
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([100, 200]);
  const bytes = await pdf.save();
  const file = new File([Uint8Array.from(bytes)], "Oath.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await relay.waitFor(() => buttonsIn(document).find(button => button.textContent === "Add spreadsheet" && !button.disabled), "roster picker");
  const previousLabels: (string | null)[] = [];
  const changes = new MutationObserver(records => previousLabels.push(...records.map(record => record.oldValue)));
  changes.observe(document.body, { subtree: true, attributeFilter: ["aria-label"], attributeOldValue: true });
  try {
    await chooseReference("Oath roster");
  } finally {
    changes.disconnect();
  }
  assert.ok(!previousLabels.includes("Oath roster worksheets, none chosen"));
  await relay.press(dialog, /^Oath roster worksheets, People$/u);
  const people = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(item => item.textContent === "People");
  assert.equal(people?.getAttribute("aria-checked"), "true");
  const search = dialog()?.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await relay.press(dialog, /^Next$/u);
  const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent === "Dry run");
  assert.ok(toggle);
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, true);
  const reason = "Oath Upload requires a dry run";
  assert.ok(toggle.closest(".ds-run-row")?.textContent?.includes(reason));
  assert.ok(dialog()?.textContent?.includes("Start dry run"));
  assert.ok(!dialog()?.textContent?.includes("Start live run"));
  await relay.client.readProfileSession();
  const request = { workflowId: "oath-upload", dryRun: false, browserMode: "headed", captureBrowserScreenshots: true, submissions: [{}] };
  const refusal = { status: 409, code: "PREFLIGHT_BLOCKED", message: reason };
  await assert.rejects(relay.client.submitStartPlan(request), refusal);
  const rerunSource = { runId: crypto.randomUUID(), expectedVersion: 1, intent: "rerun", selectedStepKeys: ["inquiry"] };
  await assert.rejects(relay.client.submitStartPlan({ ...request, rerunSource }), refusal);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
});
