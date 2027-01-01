// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { DashboardClientContext, useDashboardClient, useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { dialogFixtures } from "../../../support/helpers/dashboard/run-start-dialog-fixtures.js";
import { runDialogUpload } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { pdfRunOcrFooter, pdfRunOfferedFields, previewPdfRun, restorePdfRun, usePdfRunInput } from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { planRefusalNotice } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import { I9CheckStartInput } from "../../../../src/models/workflows/i9-check/start.js";
import { emergencyContactWorkflow } from "../../../../src/workflows/emergency-contact/workflow.js";
import { i9CheckStartWorkflow } from "../../../../src/workflows/i9-check-start/workflow.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import type { OcrFormType } from "../../../../src/models/ocr/form-registry.js";

const ACTOR = "local-operator";
const READING_A = "00000000-0000-4000-8000-0000000000a1", READING_B = "00000000-0000-4000-8000-0000000000b1";
const pdf = (digit: string) => ({ id: `00000000-0000-4000-8000-00000000000${digit}`, mediaType: "application/pdf", bytes: 12, sha256: digit.repeat(64) });
const manual = (formType: OcrFormType, sha256: string, actorId = ACTOR) => ({ kind: "manual", actorId, assertions: [{ sourcePage: 1, extraction: {
  formType, source: { kind: "operator", actorId }, readAt: "2026-11-01T00:00:00.000Z", sourceSha256: sha256, sourcePage: 1, pageKind: "blank", record: null, pageFingerprint: "f".repeat(64) } }] });
function surfaceOf(workflow: Parameters<typeof compileWorkflow>[0]) {
  const surface = compileWorkflow(workflow).descriptor.surfaces.uploadRun; assert.ok(surface); return surface;
}
const i9 = surfaceOf(i9CheckStartWorkflow), contact = surfaceOf(emergencyContactWorkflow);

function mountPdfInput() {
  const { stubClient, ACTOR_ID } = dialogFixtures();
  const upload = vi.fn(runDialogUpload);
  const client = stubClient({ uploadOcrSource: upload });
  const replacement = stubClient({});
  const root = createRoot(document.createElement("div"));
  let current: ReturnType<typeof usePdfRunInput>;
  function Input() {
    current = usePdfRunInput(useDashboardClient(), useDashboardCommandBinding(), undefined);
    return null;
  }
  const render = (change?: string) => act(async () => {
    const input = createElement(DashboardClientContext.Provider, {
      value: change === "client" ? replacement : client,
      children: createElement(Input),
    });
    const binding = createElement(FixtureCommandBinding, {
      actorId: ACTOR_ID,
      requestKey: change === "command scope" ? 1 : 0,
      children: input,
    });
    root.render(createElement(DashboardClientProvider, { client, children: binding }));
  });
  return { render, upload, input: () => current, cleanup: () => act(async () => root.unmount()) };
}

function uploadFile(name: string) {
  const bytes = new TextEncoder().encode(name);
  const file = new File([bytes], name, { type: "application/pdf" });
  return Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
}

it.each(["client", "command scope"])("clears PDF ownership when only the %s changes during upload", async change => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { render, upload, input, cleanup } = mountPdfInput();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof runDialogUpload>>>();
  const picks = { onbaseFiling: "skip", extractWithOcr: false };
  const expectCleared = () => {
    expect(input()).toMatchObject({ draft: null, loading: false, error: null, retryable: false });
    expect(input().picks).toEqual({});
  };
  try {
    await render();
    await act(async () => input().choose(contact, [uploadFile("accepted.pdf")]));
    await act(async () => {
      input().pick("onbaseFiling", picks.onbaseFiling);
      input().pick("extractWithOcr", picks.extractWithOcr);
    });
    upload.mockReturnValueOnce(pending.promise);
    let completion: Promise<void> | undefined;
    await act(async () => {
      completion = input().choose(contact, [uploadFile("delayed.pdf")]);
    });
    expect(input().draft?.files.map(file => file.source.fileName)).toEqual(["accepted.pdf"]);
    expect(input().picks).toEqual(picks);
    expect(input().loading).toBe(true);
    expect(upload).toHaveBeenCalledTimes(2);
    const [request, signal] = upload.mock.calls[1];
    expect(signal?.aborted).toBe(false);
    await render(change);
    expect(signal?.aborted).toBe(true);
    expectCleared();
    await act(async () => {
      if (change === "client") pending.resolve(await runDialogUpload(request));
      else pending.reject(new DashboardClientError({ kind: "network", message: "offline", retryable: true }));
      await completion;
    });
    expectCleared();
    await act(async () => input().retry());
    expect(upload).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
    vi.unstubAllGlobals();
  }
});
const i9Run = (actorId = ACTOR) => ({ asOf: "2026-10-01", reviewerName: "Example Reviewer", documents: [
  { document: pdf("1"), fileName: "one.pdf", readingId: READING_A, reading: manual("i9", "1".repeat(64), actorId) },
  { document: pdf("2"), fileName: "two.pdf", readingId: READING_B, reading: { kind: "subscription" } }] });
const contactRun = { document: pdf("3"), fileName: "three.pdf", readingId: READING_A, roster: null, onbaseFiling: "file", reading: manual("emergency-contact", "3".repeat(64)) };
function resubmit(surface: typeof i9, value: unknown, picks = {}) {
  const restored = restorePdfRun(surface, value, ACTOR); assert.ok(restored);
  const { submissions } = previewPdfRun(surface, restored.draft, { ...restored.picks, ...picks });
  assert.equal(submissions.length, 1);
  return submissions[0];
}

describe("the original PDF input of a rerun", () => {
  it("keeps each I-9 PDF's own reading, under a new reading ID", () => {
    const value = i9Run(), sent = I9CheckStartInput.parse(resubmit(i9, value));
    assert.deepEqual({ ...sent, documents: sent.documents.map(({ readingId: _readingId, ...document }) => document) },
      { ...value, documents: value.documents.map(({ readingId: _readingId, ...document }) => document) });
    const ids = sent.documents.map(({ readingId }) => readingId);
    assert.equal(new Set([...ids, READING_A, READING_B]).size, 4);
  });

  it("keeps a single PDF's reading and choices, adding no default the source left out", () => {
    const sent = resubmit(contact, contactRun);
    const { readingId } = EmergencyContactInputSchema.parse(sent);
    assert.deepEqual(sent, { ...contactRun, readingId });
    assert.notEqual(readingId, contactRun.readingId);
  });

  it("sends a choice made on the Start page over the original one", () => {
    assert.equal(EmergencyContactInputSchema.parse(resubmit(contact, contactRun, { onbaseFiling: "skip" })).onbaseFiling, "skip");
  });

  it("is not reused when another operator asserted the reading", () => {
    assert.equal(restorePdfRun(i9, i9Run("someone-else"), ACTOR), null);
    assert.equal(restorePdfRun(contact, { ...contactRun, reading: manual("emergency-contact", "3".repeat(64), "someone-else") }, ACTOR), null);
  });

  it("offers no OCR choice and names the reading when the original was read manually", () => {
    const state = (surface: typeof i9, value: unknown) => {
      const restored = restorePdfRun(surface, value, ACTOR); assert.ok(restored);
      return [pdfRunOfferedFields(surface, restored.draft).map(({ field }) => field), pdfRunOcrFooter(surface, restored.draft, restored.picks)];
    };
    assert.deepEqual(state(contact, contactRun), [["onbaseFiling"], "Manual reading"]);
    assert.deepEqual(state(contact, { ...contactRun, reading: { kind: "subscription" } }), [["onbaseFiling", "extractWithOcr"], "OCR on"]);
    assert.deepEqual(state(contact, { ...contactRun, reading: { kind: "subscription" }, extractWithOcr: false }), [["onbaseFiling", "extractWithOcr"], "OCR off"]);
    assert.equal(state(i9, i9Run())[1], "OCR on", "one of its PDFs is still read");
    assert.equal(state(i9, { ...i9Run(), documents: [i9Run().documents[0]] })[1], "Manual reading");
    assert.deepEqual([pdfRunOfferedFields(contact, null).length, pdfRunOcrFooter(contact, null, {})], [2, "OCR on"]);
  });

  it("is not reused when a manual reading was started with OCR off, which the run refuses", () => {
    assert.equal(restorePdfRun(contact, { ...contactRun, extractWithOcr: false }, ACTOR), null);
  });

  it("reads a PDF of its own afresh when no original stands behind it", () => {
    const restored = restorePdfRun(i9, i9Run(), ACTOR); assert.ok(restored);
    const added = { source: restored.draft.files[0].source, readingId: READING_B };
    const { submissions } = previewPdfRun(i9, { ...restored.draft, files: [added] });
    assert.deepEqual(I9CheckStartInput.parse(submissions[0]).documents.map(({ reading }) => reading), [{ kind: "subscription" }]);
  });
});

it("uses PDF numbers for active-run refusals and keeps the Queue link", () => {
  const restored = restorePdfRun(contact, contactRun, ACTOR);
  assert.ok(restored);
  const { entries } = previewPdfRun(contact, { ...restored.draft, files: [...restored.draft.files, ...restored.draft.files] });
  assert.deepEqual(entries, [{ index: 0, sourceText: "PDF 1" }, { index: 1, sourceText: "PDF 2" }]);
  assert.deepEqual(planRefusalNotice([{ entry: 2, code: "active-run-exists", message: "Already running" }], entries),
    { name: "PDF 2", sentence: "already has a run in progress", queue: true });
});
