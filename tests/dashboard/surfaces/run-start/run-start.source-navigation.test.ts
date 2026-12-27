// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler, useReducer, type ReactElement } from "react";
import { afterEach, it, vi } from "vitest";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import * as requests from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import * as pdfs from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { h, servedIn, settleAll, snapshot } from "./run-start.dialog-plan.js";

afterEach(async () => {
  await h.cleanup();
  vi.restoreAllMocks();
});

const pdf = servedIn(RUN_DIALOG_PDF_CATALOG);
const source = RUN_DIALOG_RERUN_SOURCE;
const artifact = { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: 12, sha256: "b".repeat(64) };
const previous = RerunValuesSnapshotSchema.parse({
  ...snapshot, steps: [],
  source: { ...snapshot.source, workflow: pdf.workflowId, descriptorVersion: pdf.version, outcome: "done" },
  sourceInput: { state: "available", value: { document: artifact, fileName: "previous.pdf", extractWithOcr: false, form: "w4" } },
});
type Reply = Awaited<ReturnType<DashboardClient["rerunValues"]>>;

async function openPdf(upload = false) {
  const pending = Promise.withResolvers<Reply>();
  const second = Promise.withResolvers<Reply>();
  const latest = Promise.withResolvers<Reply>();
  const read = vi.fn<DashboardClient["rerunValues"]>().mockReturnValueOnce(pending.promise).mockReturnValueOnce(second.promise).mockReturnValue(latest.promise);
  const restore = vi.spyOn(pdfs, "restorePdfRun");
  const preview = vi.spyOn(requests, "useRunStartInputPreview");
  const applied = vi.fn();
  const plan = vi.fn(async () => { throw new Error("unexpected plan"); });
  const command = vi.fn(async () => { throw new Error("unexpected command"); });
  const commits: { visible: boolean; stage: string | undefined; text: string; submissions: number | undefined; input: Parameters<typeof requests.useRunStartInputPreview>[0] | undefined }[] = [];
  const record = () => {
    const visible = document.querySelector(".launch-dialog") !== null;
    const stage = document.querySelector('ol[aria-label="Run configuration path"] [aria-current="step"]')?.textContent?.replace(/^\d+/u, "").trim();
    const result = preview.mock.results.at(-1);
    const submissions = result?.type === "return" ? result.value.submissions.length : undefined;
    commits.push({ visible, stage, text: document.body.textContent ?? "", submissions, input: preview.mock.calls.at(-1)?.[0] });
  };
  let route: AppRouteState = { start: true, view: upload ? {} : { launchRerun: source } };
  function Routed({ children }: { children: ReactElement }) {
    const [, refresh] = useReducer((n: number) => n + 1, 0);
    return createElement(ViewNavigationProvider, { route, children, setRoute(next) {
      route = typeof next === "function" ? next(route) : next;
      refresh();
    } });
  }
  const dialog = await h.openDialog(h.stubClient({
    rerunValues: read, submitStartPlan: plan, executeCommand: command,
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({
      fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z", artifact,
    }),
  }), { workflows: [pdf], panelWorkflowId: pdf.workflowId, ...(upload ? {} : { rerunSource: source }) }, applied,
  child => createElement(Routed, { children: createElement(Profiler, { id: "source", onRender: record }, child) }));
  const navigate = async (open: boolean, next?: typeof source) => {
    route = { start: open, view: next ? { launchRerun: next } : {} };
    commits.length = 0;
    await dialog.rerender({ open, rerun: next ? { source: next } : undefined });
  };
  function expectIdle() {
    assert.equal(plan.mock.calls.length, 0);
    assert.equal(command.mock.calls.length, 0);
    assert.equal(applied.mock.calls.length, 0);
  }
  function expectEmpty() {
    const first = commits[0];
    const drawn = commits.find(commit => commit.visible);
    assert.ok(drawn);
    assert.equal(drawn.stage, "Input");
    assert.match(drawn.text, /No PDFs selected/u);
    assert.doesNotMatch(drawn.text, /previous\.pdf/u);
    assert.ok(first);
    assert.doesNotMatch(first.text, /original input cannot be reused|Could not load the earlier run|Retry/u);
    assert.equal(first.input?.pdfInput.draft, null);
    assert.deepEqual(first.input?.pdfInput.picks, {});
    assert.equal(first.input?.snapshot, null);
    assert.equal(first.submissions, 0);
    assert.equal(first.input?.draft.sourceInputUnchanged, false);
    assert.equal(first.input?.draft.text, "");
    assert.equal(dialog.disabled("Next"), true);
    expectIdle();
  }
  return { dialog, navigate, pending, second, latest, read, restore, preview, expectIdle, expectEmpty };
}

it.each(["Close", "Back"])("ignores a PDF rerun resolving after %s before ordinary Run reopens", async action => {
  const { dialog, navigate, pending, read, restore, expectEmpty } = await openPdf();
  assert.equal(read.mock.calls.length, 1);
  if (action === "Close") await dialog.press("Close");
  await navigate(false);
  await act(async () => pending.resolve({ state: "available", snapshot: previous }));
  await navigate(true);
  expectEmpty();
  assert.equal(restore.mock.calls.length, 0);
});

it("drops an uploaded PDF on the first ordinary Input commit after closing", async () => {
  const { dialog, navigate, expectEmpty } = await openPdf(true);
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(picker);
  const bytes = new Uint8Array(artifact.bytes);
  const file = new File([bytes], "previous.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  Object.defineProperty(picker, "files", { value: [file] });
  await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  await settleAll();
  assert.match(dialog.text(), /previous\.pdf/u);
  await dialog.press("Close");
  await navigate(false);
  await navigate(true);
  expectEmpty();
});

it.each(["reopen", "switch"])("keeps the new PDF request when a prior load settles after %s", async action => {
  const { navigate, pending, second, latest, read, restore, preview, expectIdle } = await openPdf();
  if (action === "reopen") await navigate(false);
  const next = action === "reopen" ? source : { ...source, expectedVersion: PositiveIntSchema.parse(4) };
  await navigate(true, next);
  assert.equal(read.mock.calls.length, 2);
  await act(async () => pending.resolve({ state: "available", snapshot: previous }));
  assert.equal(restore.mock.calls.length, 0);
  const newest = { ...source, expectedVersion: PositiveIntSchema.parse(5) };
  await navigate(true, newest);
  assert.equal(read.mock.calls.length, 3);
  await act(async () => second.resolve({ state: "refused", code: "sample-run" }));
  assert.equal(restore.mock.calls.length, 0);
  assert.deepEqual(h.closed, []);
  const current = RerunValuesSnapshotSchema.parse({ ...previous, source: { ...previous.source, version: newest.expectedVersion } });
  await act(async () => latest.resolve({ state: "available", snapshot: current }));
  await settleAll();
  assert.equal(restore.mock.calls.length, 1);
  assert.equal(preview.mock.calls.at(-1)?.[0].pdfInput.draft?.files[0]?.source.fileName, "previous.pdf");
  expectIdle();
});

it.each(["ready", "failed"])("clears a %s source before the first ordinary Input commit without closing", async result => {
  const { dialog, navigate, pending, preview, expectEmpty } = await openPdf();
  await act(async () => {
    if (result === "ready") pending.resolve({ state: "available", snapshot: previous });
    else pending.reject(new Error("unavailable"));
  });
  await settleAll();
  if (result === "ready") assert.deepEqual(preview.mock.calls.at(-1)?.[0].snapshot, previous);
  else assert.match(dialog.text(), /Could not load the earlier run.*Retry/su);
  await navigate(true);
  expectEmpty();
});
