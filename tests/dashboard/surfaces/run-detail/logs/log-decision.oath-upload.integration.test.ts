// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { afterEach, describe, it, vi } from "vitest";
import { operatorOcrFields } from "../../../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../../../src/models/ocr/review-record.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { OATH_TARGET } from "../../../../support/fixtures/oath-signature.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const TITLE = "Check the ticket in ServiceNow";
const THERE = "The ticket and PDF are there";
const MISSING = "The ticket or PDF is missing or wrong";
const TICKET = "HRC0012345";
const world = createRunJourneyWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

type Relay = Omit<Awaited<ReturnType<typeof world.open>>, "restart">;

const checkCard = () => document.querySelector<HTMLFormElement>(`[data-decision-state="parked"] form[aria-label="${TITLE}"]`);
const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"], [role="dialog"]');
const confirmButton = () => buttonsIn(checkCard() ?? document.createElement("div")).find(button => button.textContent === "Confirm");
const picker = new RegExp(`^(?:${THERE}|${MISSING}|Answer)$`, "u");

async function oathPdf() {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle("Oath journey");
  pdf.addPage([100, 200]);
  return pdf.save();
}

async function reviewSigner(relay: Relay, runId: string) {
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "oath", sourcePage: 1 }]);
  const command = async (type: string, expectedRevision: number, payload: unknown) => {
    const result = await relay.client.executeCommand({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type, target: { runId, expectedRevision }, payload });
    assert.equal(result.state, "applied", JSON.stringify(result));
  };
  await command("add-ocr-record", 1, { pages });
  const section = await relay.client.runSection(runId, "review");
  assert.ok(section.section === "review" && section.payload.ocr);
  const { revision } = section.payload.ocr;
  const record = revision.records.at(-1);
  assert.ok(record);
  const read = (raw: string) => ({ state: "read", raw, confidence: 1 } as const);
  const fields = operatorOcrFields(revision.seed, pages, {
    printedName: read(OATH_TARGET.expectedName), employeeId: read(OATH_TARGET.emplId), signatureDate: read("11/01/2026"),
    employeeSigned: read("yes"), officerSigned: read("yes"),
  }, systemClock.now().toISOString());
  await command("correct-ocr-record", revision.revision, { recordId: record.recordId, fields, assertedEid: OATH_TARGET.emplId });
  await command("restore-ocr-record", revision.revision + 1, { recordId: record.recordId });
}

async function startOath(relay: Relay, bytes: Uint8Array) {
  vi.stubGlobal("crypto", webcrypto);
  await relay.client.readProfileSession();
  const roster = await relay.importSpreadsheet({ name: crypto.randomUUID(), sheet: "People", fields: ["eid", "fullName"],
    rows: [[OATH_TARGET.emplId, OATH_TARGET.expectedName]] });
  const fileName = "Oaths.pdf";
  const { artifact } = await relay.client.uploadOcrSource({ fileName, bytes });
  const parent = await relay.start("oath-upload", { document: artifact, fileName, readingId: crypto.randomUUID(),
    roster: null, reading: { kind: "subscription" }, extractWithOcr: false }, { workbookReferences: [roster] });
  const owner = await relay.waitFor(() => relay.stored.parkedReview(parent), "the oath review at the gate");
  await reviewSigner(relay, owner);
  await relay.show(parent, "review");
  await relay.press(() => document, /^Approve records$/u);
  await relay.waitFor(() => relay.stored.gateAnswers(owner).find(answer => answer.gateId === "approve-records"), "the approval");
  return parent;
}

async function waitForCheck(relay: Relay, parent: string) {
  await relay.waitingOnAnswer(parent, "parked-write");
  await relay.show(parent);
  const card = await relay.waitFor(checkCard, "the ServiceNow check");
  assert.match(card.textContent ?? "", /Find HDH New Hire Oaths and open Oaths\.pdf/u);
  assert.match(card.textContent ?? "", /Relay will not submit again/u);
  assert.doesNotMatch(card.textContent ?? "", /verified/iu);
}

async function confirmTicket(relay: Relay, parent: string) {
  await relay.choose(checkCard, picker, THERE);
  await relay.type(checkCard, "ServiceNow ticket number", "HRC12");
  assert.equal(confirmButton()?.disabled, true, "a value that is not an HRC ticket number cannot be sent");
  await relay.type(checkCard, "ServiceNow ticket number", TICKET);
  await relay.press(checkCard, /^Confirm$/u);
  await relay.press(confirmDialog, /^Record my check$/u);
  await relay.ends(parent, "done");
  await relay.show(parent);
  const checked = await relay.waitFor(() => [...document.querySelectorAll("[data-answered]")]
    .find(node => node.textContent?.includes(`Checked by staff · ${TICKET}`)), "the recorded staff check");
  assert.doesNotMatch(checked.textContent ?? "", /verified/iu);
  assert.match(JSON.stringify(await relay.queueRow(parent)), new RegExp(`Checked by staff · ${TICKET}`, "u"));
}

const inquiryParked = (relay: Relay) => relay.stored.parkedWrites().filter(write => write.task === "servicenow/submit-inquiry").length;

describe("a live Oath Upload after the ServiceNow Submit", () => {
  it("finishes only after staff enter the ticket number, and records it as checked by staff", async () => {
    const relay = await world.open();
    const parent = await startOath(relay, await oathPdf());
    await waitForCheck(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    await confirmTicket(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    assert.equal(inquiryParked(relay), 0);
  }, 240_000);

  it("ends failed and tells staff to file by hand when the ticket is missing or wrong", async () => {
    const relay = await world.open();
    const parent = await startOath(relay, await oathPdf());
    await waitForCheck(relay, parent);
    await relay.choose(checkCard, picker, MISSING);
    await relay.press(checkCard, /^Confirm$/u);
    await relay.press(confirmDialog, /^Mark as failed$/u);
    await relay.ends(parent, "failed");
    assert.match(JSON.stringify(await relay.queueRow(parent)), /File the ServiceNow inquiry by hand/u);
    assert.equal(relay.worker.inquiryClicks(), 1);
    assert.equal(inquiryParked(relay), 1);
  }, 240_000);

  it("asks staff the same question after a lost Submit reply and never clicks again", async () => {
    const relay = await world.open();
    relay.worker.loseInquiryReply();
    const parent = await startOath(relay, await oathPdf());
    await waitForCheck(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    await confirmTicket(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    assert.equal(inquiryParked(relay), 0);
  }, 240_000);

  it("keeps the question after a restart and submits nothing while waiting", async () => {
    const first = await world.open();
    const parent = await startOath(first, await oathPdf());
    await waitForCheck(first, parent);
    const relay = await first.restart();
    await waitForCheck(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    await confirmTicket(relay, parent);
    assert.equal(relay.worker.inquiryClicks(), 1);
    assert.equal(inquiryParked(relay), 0);
  }, 300_000);

  it("never submits the same PDF a second time", async () => {
    const relay = await world.open();
    const bytes = await oathPdf();
    const parent = await startOath(relay, bytes);
    await waitForCheck(relay, parent);
    await confirmTicket(relay, parent);
    const second = await startOath(relay, bytes);
    await relay.waitFor(() => relay.stored.runs().find(run => run.runId === second && (run.state === "terminal" || run.state === "parked-write")),
      "the second run to stop");
    assert.equal(relay.worker.inquiryClicks(), 1);
    assert.notEqual(relay.stored.runs().find(run => run.runId === second)?.outcome, "done");
  }, 360_000);
});

it("stops before ServiceNow when an approved signer fails", async () => {
  const relay = await world.open();
  relay.worker.failSigner();
  const parent = await startOath(relay, await oathPdf());
  await relay.ends(parent, "failed");
  assert.ok(relay.stored.failures().some(row => row.runId === parent && row.code === "OATH_SIGNERS_UNVERIFIED"));
  assert.equal(relay.worker.inquiryClicks(), 0);
  assert.equal(inquiryParked(relay), 0);
}, 240_000);
