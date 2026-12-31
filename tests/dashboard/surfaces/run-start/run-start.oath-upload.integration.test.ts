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

const dialog = () => document.querySelector('[role="dialog"]');
const dialogText = () => dialog()?.textContent ?? "";

async function syntheticPdf() {
  const document = await PDFDocument.create({ updateMetadata: false });
  document.addPage([100, 200]);
  const bytes = await document.save();
  const file = new File([Uint8Array.from(bytes)], "Oath.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  return file;
}

it("shows the served Oath Upload hold from Input to review and stores nothing until a dry run is chosen", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  await relay.importSpreadsheet({ name: "Oath roster", sheet: "People", fields: ["eid", "fullName"], rows: [["10800001", "Example, Robin"]] });
  await relay.show();
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^Oath Upload$/u);
  const input = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="file"]'), "the PDF picker");
  assert.match(dialogText(), /Oath Upload requires a dry run\. Relay stops before saving the signature date or submitting the inquiry\./u);

  Object.defineProperty(input, "files", { configurable: true, value: [await syntheticPdf()] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await relay.waitFor(() => buttonsIn(document).find(button => button.textContent === "Add spreadsheet" && !button.disabled), "the roster picker");
  await chooseReference("Oath roster");
  await relay.press(dialog, /^Next$/u);

  const toggle = await relay.waitFor(() => [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')]
    .find(node => node.closest("label")?.textContent === "Dry run"), "the Dry run switch");
  const row = () => toggle.closest(".ds-run-row")?.textContent ?? "";
  assert.equal(toggle.checked, false);
  assert.match(row(), /Relay stops before saving the signature date or submitting the inquiry\./u);
  assert.match(row(), /Oath Upload requires a dry run/u);
  const start = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Start run");
  assert.ok(start);
  assert.equal(start.disabled, true);
  assert.equal(buttonsIn(document).some(button => button.textContent === "Start live run"), false);
  await act(async () => { start.click(); });

  await act(async () => { toggle.click(); });
  await relay.waitFor(() => buttonsIn(document).find(button => button.textContent === "Start dry run"), "the dry run action");
  assert.equal(buttonsIn(document).some(button => button.textContent === "Start live run"), false);
  assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
  assert.equal(relay.stored.writeIntents(), 0);
});
