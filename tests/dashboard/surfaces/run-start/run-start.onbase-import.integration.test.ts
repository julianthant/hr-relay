// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { contactReview } from "../../../support/helpers/dashboard/journey-contact-review.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const dialog = () => document.querySelector('[role="dialog"]');
const dialogText = () => dialog()?.textContent ?? "";

async function syntheticPdf() {
  const document = await PDFDocument.create({ updateMetadata: false });
  document.addPage([100, 200]);
  const bytes = await document.save();
  const file = new File([Uint8Array.from(bytes)], "Scanned.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  return file;
}

it("starts OnBase Import from a PDF and files the reviewed page without a contact Save", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  await relay.show();
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^OnBase Import$/u);
  const input = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="file"]'), "the PDF picker");
  assert.ok(input.multiple);
  Object.defineProperty(input, "files", { configurable: true, value: [await syntheticPdf()] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await relay.press(dialog, /^Next$/u);
  const extract = await relay.waitFor(() => [...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
    .find(node => node.closest("label")?.textContent?.includes("Extract with OCR")), "the OCR switch");
  assert.equal(extract.checked, true);
  await act(async () => { extract.click(); });
  await relay.waitFor(() => dialogText().includes("· OCR off") || undefined, "manual entry in the footer");
  assert.match(dialogText(), /OnBase Import/u);
  await relay.press(dialog, /^Start live run$/u);
  const parent = await relay.waitFor(() => relay.stored.runs()[0]?.runId, "the PDF run");
  const owner = await relay.waitFor(() => relay.stored.parkedReview(parent), "the PDF review");
  assert.deepEqual(relay.stored.writeAttempts(), []);
  await relay.client.readProfileSession();
  const recordId = await contactReview(relay, owner, 1, { name: "Example Contact", phone: "2025550111" });
  await relay.show(parent, "review");
  await relay.waitFor(() => document.querySelector(`[data-review-record-id="${recordId}"]`), "the reviewed record");
  await relay.press(() => document, /^Approve records$/u);
  await relay.ends(parent, "done");
  assert.equal(relay.stored.gateAnswers(owner).filter(answer => answer.gateId === "approve-records").length, 1);
  assert.deepEqual(relay.stored.contacts(), []);
  assert.equal(relay.stored.writeAttempts().length, 1);
  await relay.waitFor(() => document.querySelector(`[data-queue-record-id="${recordId}"]`)?.textContent?.match(/Saved/u), "the saved filing");
}, 180_000);
