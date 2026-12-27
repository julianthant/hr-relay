// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { admitOcrExtraction } from "../../../src/models/ocr/extraction.js";
import { RunResultRecordSchema } from "../../../src/models/run/result.js";
import { I9CheckStartResultSchema } from "../../../src/models/workflows/i9-check/batch.js";
import { I9_CHECK_REFERENCE } from "../../../src/models/workflows/i9-check/start.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { i9PageSubmission } from "../../support/fixtures/i9-check-start.js";
import { sourceFixture } from "../../support/fixtures/ocr/source-pages.js";
import { i9PersonPages } from "../../support/helpers/backend/i9-check-start-world.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
type Relay = Awaited<ReturnType<typeof openJourney>>;

async function openJourney(journey: "signers" | "missing" | "retry" | "cancel") {
  const counts = { mounts: 0, dayReads: 0, runReads: 0, commands: 0, storedRuns: 0, peopleReads: 0, workbookReads: 0 };
  const phase = (stage: string) => console.info("I-9 review", journey, stage, JSON.stringify(counts));
  phase("open");
  const relay = await world.open();
  const send = globalThis.fetch;
  const observe: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(relay.origin + "/api/v1/")) {
      const { pathname } = new URL(url);
      if (pathname === "/api/v1/dashboard") counts.dayReads++;
      if (pathname === "/api/v1/commands") counts.commands++;
      if ((init?.method ?? "GET") === "GET") {
        if (pathname.startsWith("/api/v1/runs/")) counts.runReads++;
        if (pathname.startsWith("/api/v1/workbooks/")) counts.workbookReads++;
      }
    }
    return send(input, init);
  };
  vi.stubGlobal("fetch", observe);
  const runs = relay.stored.runs;
  relay.stored.runs = () => {
    counts.storedRuns++;
    return runs();
  };
  const people = relay.stored.i9People;
  relay.stored.i9People = id => {
    counts.peopleReads++;
    return people(id);
  };
  phase("setup");
  return { ...relay, phase, show: (...args: Parameters<typeof relay.show>) => {
    counts.mounts++;
    phase("mount review");
    return relay.show(...args);
  } };
}

const empty = { workbooks: [], saves: 0, updates: 0 };

async function packet(relay: Relay, count: number, second = false) {
  const file = await PDFDocument.create({ updateMetadata: false });
  for (let page = 0; page < count; page++) file.addPage([25, 50]);
  if (second) file.setTitle("Second packet");
  const bytes = await file.save();
  const fileName = second ? "Second packet.pdf" : "Example packet.pdf";
  const { artifact } = await relay.client.uploadOcrSource({ fileName, bytes });
  const { pdf } = await import("pdf-to-img");
  await using rendered = await pdf(new Uint8Array(bytes), { scale: 2 });
  const sourceSha256 = createHash("sha256").update(await rendered.getPage(1)).digest("hex");
  const avery = i9PersonPages("10000001", "Avery");
  const blair = i9PersonPages("10000002", "Blair");
  const pages = second ? blair : [...avery, ...blair, blair[0]];
  const assertions = sourceFixture(count, "i9").inputs.map((page, index) => {
    const submission = i9PageSubmission(page, pages[index]);
    const result = admitOcrExtraction({ ...submission, sourceSha256, source: { kind: "operator", actorId: "local-operator" } });
    assert.ok(result.admitted);
    return { sourcePage: page.sourcePage, extraction: result.extraction };
  });
  return { document: artifact, readingId: crypto.randomUUID(), fileName, reading: { kind: "manual", actorId: "local-operator", assertions } };
}

async function review(relay: Relay, incomplete: boolean) {
  vi.stubGlobal("crypto", webcrypto);
  await relay.client.readProfileSession();
  const roster = await relay.importSpreadsheet({ name: "Action History", sheet: "History", fields: I9_CHECK_REFERENCE.fields,
    rows: ["10000001", "10000002"].map(id => [id, "000012345", "2024-01-01", "TER"]) });
  const count = incomplete ? 4 : 5;
  relay.phase("prepare packets");
  const documents = [await packet(relay, count)];
  relay.phase("start");
  const id = await relay.start("i9-check-start", { documents, asOf: "2026-11-01", reviewerName: "Example Reviewer" },
    { workbookReferences: [roster], dryRun: incomplete });
  const owner = await relay.waitFor(() => relay.stored.reviews()[0], "the PDF review");
  return { id, owner, roster, records: await approve(relay, owner, count) };
}

async function approve(relay: Relay, owner: string, count: number, employee?: string) {
  relay.phase("review gate");
  await relay.waitingOnAnswer(owner);
  const section = await relay.client.runSection(owner, "review");
  assert.ok(section.section === "review" && section.payload.ocr);
  relay.phase("correct records");
  const { revision } = section.payload.ocr;
  assert.equal(revision.records.length, count);
  const selected = employee === undefined ? revision.records.slice(0, -1) : revision.records;
  for (const [index, record] of selected.entries()) {
    const result = await relay.client.executeCommand({ family: "ocr-review", type: "correct-ocr-record", commandId: crypto.randomUUID(),
      requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), source: "dashboard",
      target: { runId: owner, expectedRevision: revision.revision + index },
      payload: { recordId: record.recordId, fields: record.fields, assertedEid: employee ?? (index < 2 ? "10000001" : "10000002") } });
    assert.equal(result.state, "applied");
  }
  await relay.show(owner, "review");
  relay.phase("approve");
  if (employee === undefined) await excludeLast(relay, count);
  await relay.press(() => document, /^Approve records$/u);
  await relay.waitFor(() => relay.stored.gateAnswers(owner).find(answer => answer.gateId === "approve-records"), "the approved records");
  const approved = await relay.client.runSection(owner, "review");
  assert.ok(approved.section === "review" && approved.payload.ocr);
  const saved = approved.payload.ocr;
  if (employee === undefined) {
    assert.equal(saved.revision.records.at(-1)?.assertedEid, null);
    assert.equal(saved.revision.records.at(-1)?.discarded, true);
  }
  assert.deepEqual(saved.approvedSnapshots[0]?.selectedRecordIds, selected.map(record => record.recordId));
  relay.phase("approved");
  return revision.records;
}

async function excludeLast(relay: Relay, count: number) {
  const checkbox = await relay.waitFor(() => document.querySelector<HTMLButtonElement>(
    `[aria-label="Record ${count}"] [aria-label="Record selection"] [role="checkbox"]:enabled`), "the unresolved page");
  assert.equal(checkbox.getAttribute("aria-checked"), "true");
  await act(async () => { checkbox.click(); });
}

function card(id: string) {
  return document.querySelector<HTMLElement>(`[data-demo-row-id="${id}"]`);
}

function cancelRunDialog() {
  return [...document.querySelectorAll('[role="dialog"]')].find(dialog => {
    const titleId = dialog.getAttribute("aria-labelledby");
    return titleId !== null && document.getElementById(titleId)?.textContent === "Cancel this run?";
  }) ?? null;
}

async function pages(relay: Relay, batch: Awaited<ReturnType<typeof review>>, labels: string[]) {
  await expand(relay, batch.id, "optional");
  const root = () => card(batch.id);
  for (const [index, record] of batch.records.entries()) {
    const label = `Page ${index + 1} · Section ${index % 2 + 1}`;
    const line = () => root()?.querySelector(`tr[data-queue-record-id="${record.recordId}"] button[aria-pressed]`);
    await relay.waitFor(() => line()?.getAttribute("aria-label")?.endsWith(", " + labels[index].toLowerCase()) ? line() : undefined, label + " " + labels[index]);
    assert.ok(line()?.textContent?.includes(label));
  }
}

async function expand(relay: Relay, id: string, disclosure: "optional" | "required") {
  const root = () => card(id);
  const toggle = await relay.waitFor(() => root()?.querySelector<HTMLButtonElement>("[data-queue-chevron]"), "the I-9 group");
  if (toggle.getAttribute("aria-expanded") === "false") await act(async () => { toggle.click(); });
  const memberToggle = () => [...root()?.querySelectorAll<HTMLButtonElement>("[data-queue-members] button[aria-expanded]") ?? []]
    .find(button => /^Show (?:\d+ more|fewer)$/u.test(button.textContent ?? ""));
  const more = disclosure === "required" ? await relay.waitFor(memberToggle, "the I-9 member disclosure") : memberToggle();
  if (more?.getAttribute("aria-expanded") === "false") await act(async () => { more.click(); });
}

it("opens both PDFs and each failed signer from Queue without showing conflicting employee facts", async () => {
  const relay = await openJourney("signers");
  vi.stubGlobal("crypto", webcrypto);
  await relay.client.readProfileSession();
  relay.conflictWithFailedSigners();
  const roster = await relay.importSpreadsheet({ name: "Action History", sheet: "History", fields: I9_CHECK_REFERENCE.fields,
    rows: [["10000002", "000012345", "2024-01-01", "TER"]] });
  relay.phase("prepare packets");
  const documents = [await packet(relay, 2), await packet(relay, 2, true)];
  assert.notEqual(documents[0].document.sha256, documents[1].document.sha256);
  relay.phase("start");
  const id = await relay.start("i9-check-start", { documents, asOf: "2026-11-01", reviewerName: "Example Reviewer" },
    { workbookReferences: [roster], dryRun: false });
  const owners = [];
  for (const [index, packet] of documents.entries()) {
    const owner = await relay.waitFor(() => relay.stored.ocrFor(id, packet.document.sha256), "the PDF run");
    const records = await approve(relay, owner, 2, index === 0 ? "10000001" : "10000002");
    owners.push({ owner, records });
  }
  relay.phase("wait for terminal");
  await relay.ends(id, "done");
  relay.phase("terminal queue");
  const parent = await relay.waitFor(() => card(id)?.querySelector<HTMLButtonElement>("button[data-queue-open]"), "the I-9 parent");
  await act(async () => { parent.click(); });
  await opened(relay, id, "logs");
  await expand(relay, id, "required");
  assert.ok(card(id)?.querySelector('[data-queue-members="all"]'));
  for (const [index, { owner, records }] of owners.entries()) {
    for (const [page, record] of records.entries()) {
      const label = `PDF ${index + 1} · Page ${page + 1} · Section ${page + 1}`;
      const status = index === 0 ? ", needs review" : ", done";
      const line = await relay.waitFor(() => card(id)?.querySelector<HTMLButtonElement>(
        `tr[data-queue-record-id="${record.recordId}"] button[aria-pressed][aria-label$="${status}"]`), label + status);
      assert.ok(line.textContent?.includes(label));
      assert.ok(line.getAttribute("aria-label")?.endsWith(status));
      await act(async () => { line.click(); });
      await opened(relay, owner, "review");
    }
    const signer = relay.stored.signer(owner);
    assert.ok(signer);
    const line = await relay.waitFor(() => card(signer)?.querySelector<HTMLButtonElement>('button[aria-pressed][aria-label$=", failed"]'), "failed signer");
    assert.ok(line.getAttribute("aria-label")?.endsWith(", failed"));
    await act(async () => { line.click(); });
    await opened(relay, signer, "logs");
  }
  relay.phase("queue facts");
  const [avery, blair] = relay.stored.i9People(id);
  const { queueSurfaces } = await relay.client.dashboardDay(systemClock.todayLocal());
  const averyRow = queueSurfaces.find(row => row.runId === avery.id);
  const blairRow = queueSurfaces.find(row => row.runId === blair.id);
  assert.ok(averyRow && blairRow);
  assert.equal(averyRow.facts.state, "absent");
  const facts = blairRow.facts;
  assert.ok(facts.state === "present");
  expect(facts.value).toContainEqual({ label: "EID", value: "10000002" });
  const row = card(avery.id);
  assert.ok(row);
  assert.equal(row.textContent?.includes("10000002"), false);
  const person = row.querySelector<HTMLButtonElement>("button[aria-pressed]");
  assert.ok(person);
  await act(async () => { person.click(); });
  await opened(relay, avery.id, "logs");
  await relay.waitFor(() => document.body.textContent?.includes("Employee ID does not match") ? true : undefined, "the conflict in the person’s Logs");
  const output = I9CheckStartResultSchema.parse(RunResultRecordSchema.parse(relay.stored.result(id)).result.value);
  relay.phase("workbook");
  assert.deepEqual((await relay.spreadsheetRows(output.workbook.libraryId))[0].slice(1, 7), ["", "", "", "", "Employee ID does not match", ""]);
  relay.phase("complete");
}, 180_000);

async function opened(relay: Relay, id: string, section: string) {
  await relay.waitFor(() => {
    const query = new URLSearchParams(window.location.search);
    return query.get("run") === id && query.get("section") === section ? true : undefined;
  }, section + " for the selected run");
}

it("shows the missing section and the unresolved page left out in Review", async () => {
  const relay = await openJourney("missing");
  const batch = await review(relay, true);
  relay.phase("wait for terminal");
  await relay.ends(batch.id, "done");
  relay.phase("terminal queue");
  await pages(relay, batch, ["Done", "Done", "Needs review", "Needs lookup"]);
  assert.deepEqual(relay.stored.publications(batch.id), empty);
  relay.phase("complete");
}, 180_000);

it.each(["retry", "cancel"] as const)("keeps the approved people on screen through %s", async action => {
  const relay = await openJourney(action);
  relay.breakUcpath();
  const batch = await review(relay, false);
  const { id, roster } = batch;
  relay.phase("people");
  const people = () => relay.stored.i9People(id);
  const failed = await relay.waitFor(() => people().find(row => row.outcome === "failed"), "the failed person");
  const first = await relay.waitFor(() => people().find(row => row.outcome === "done"), "the successful person");
  const retained = relay.stored.result(first.id);
  expect(retained).toMatchObject({ result: { value: { row: { action: "Keep", ppsEid: "000012345" } } } });
  relay.phase("wait for partial");
  await relay.waitFor(() => card(id)?.textContent?.includes("Partial") ? true : undefined, "Partial on the Queue card");
  relay.phase("partial queue");
  expect(await relay.queueRow(id)).toMatchObject({ status: "blocked", cardLine: "Partial" });
  await pages(relay, batch, ["Done", "Done", "Failed", "Failed", "Needs lookup"]);
  assert.deepEqual(relay.i9Searches().sort(), ["Avery", "Blair"]);
  assert.deepEqual(relay.stored.publications(id), empty);
  relay.repairUcpath();
  relay.phase("dispatch decision");
  if (action === "retry") {
    await relay.press(() => card(failed.id), /^Retry failed member$/u);
    relay.phase("wait for terminal");
    await relay.ends(id, "done");
  } else {
    await relay.press(() => card(id)?.querySelector("[data-queue-row-actions]") ?? null, /^Cancel run$/u);
    await relay.press(cancelRunDialog, /^Cancel the run$/u);
    relay.phase("wait for terminal");
    await relay.ends(id, "cancelled");
  }
  relay.phase("terminal replay");
  const request = CommandRequestSchema.parse(relay.stored.decision(action === "retry" ? failed.id : id));
  assert.equal(request.type, action);
  assert.equal((await relay.client.executeCommand(request)).state, "already-applied");
  assert.deepEqual(relay.stored.result(first.id), retained);
  relay.phase("terminal queue");
  if (action === "cancel") {
    const ended = await relay.queueRow(failed.id);
    assert.equal(ended.actions.some(action => action.kind === "command" && action.command === "retry"), false);
    assert.equal((await relay.client.runDetail(failed.id)).childRetry, undefined);
    assert.deepEqual(relay.i9Searches().sort(), ["Avery", "Blair"]);
    assert.deepEqual(relay.stored.publications(id), empty);
    relay.phase("complete");
    return;
  }
  await pages(relay, batch, ["Done", "Done", "Done", "Done", "Needs lookup"]);
  assert.deepEqual(relay.i9Searches().sort(), ["Avery", "Blair", "Blair"]);
  const output = I9CheckStartResultSchema.parse(RunResultRecordSchema.parse(relay.stored.result(id)).result.value);
  assert.equal(output.reference.snapshot.version, roster.expectedVersion);
  assert.deepEqual(output.tracker.rows.map(row => row.ucpathEmplId), ["10000001", "10000002"]);
  assert.deepEqual(relay.stored.publications(id), { workbooks: [output.workbook.libraryId], saves: 1, updates: 1 });
  relay.phase("workbook");
  assert.equal((await relay.spreadsheetRows(output.workbook.libraryId)).length, 2);
  relay.phase("complete");
}, 180_000);
