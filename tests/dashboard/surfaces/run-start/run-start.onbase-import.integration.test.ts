// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { operatorOcrFields } from "../../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../../src/models/ocr/review-record.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { sourceFixture, submittedPage } from "../../../support/fixtures/ocr/source-pages.js";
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

type ContactRelay = Awaited<ReturnType<typeof world.open>>;

async function contactReview(relay: ContactRelay, runId: string, sourcePage: number, { name, phone }: { name: string; phone: string }) {
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "emergency-contact", sourcePage }]);
  const command = async (type: string, expectedRevision: number, payload: unknown) => {
    const result = await relay.client.executeCommand({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type, target: { runId, expectedRevision }, payload });
    assert.equal(result.state, "applied", JSON.stringify(result));
  };
  await command("add-ocr-record", 1 + (sourcePage - 1) * 3, { pages });
  const section = await relay.client.runSection(runId, "review");
  assert.ok(section.section === "review" && section.payload.ocr);
  const { revision } = section.payload.ocr;
  const record = revision.records.at(-1);
  assert.ok(record);
  const [input] = sourceFixture().inputs;
  assert.ok(input);
  const sample = submittedPage(input, "Example, Manual");
  assert.ok(sample.record);
  const fields = operatorOcrFields(revision.seed, pages, { ...sample.record.answers,
    "employee.employeeId": { state: "read", raw: "10800001", confidence: 1 },
    "contact.name": { state: "read", raw: name, confidence: 1 },
    "contact.cellPhone": { state: "read", raw: phone, confidence: 1 },
  }, systemClock.now().toISOString());
  await command("correct-ocr-record", revision.revision, { recordId: record.recordId, fields, assertedEid: "10800001",
    contactAddress: { kind: "explicit", fields: { address1: "1 Example Street", address2: "Unit 2", city: "Example", state: "CA", postalCode: "90000", country: "United States" } } });
  await command("restore-ocr-record", revision.revision + 1, { recordId: record.recordId });
  return record.recordId;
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
  const extract = await relay.waitFor(() => [...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
    .find(node => node.closest("label")?.textContent?.includes("Extract with OCR")), "the OCR switch");
  await act(async () => { extract.click(); });
  await relay.press(dialog, /^Next$/u);
  assert.match(dialogText(), /OnBase Import/u);
  await relay.press(dialog, /^Start live run$/u);
  const parent = await relay.waitFor(() => relay.stored.runs()[0]?.runId, "the PDF run");
  const owner = await relay.waitFor(() => relay.stored.parkedReview(parent), "the PDF review");
  assert.deepEqual(relay.stored.writeAttempts(), []);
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
