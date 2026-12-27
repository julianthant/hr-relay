// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler, startTransition, Suspense, useReducer, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { RunStartDialog } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { afterEach, it, vi } from "vitest";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import * as requests from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import * as pdfs from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { RUN_DIALOG_ONBOARDING_CATALOG, RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { h, planFor, servedIn, settleAll, settleLong, snapshot } from "./run-start.dialog-plan.js";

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

function scopedPdf(oneClick: boolean, overrides: Partial<DashboardClient> = {}) {
  const pending = Promise.withResolvers<Reply>();
  const read = vi.fn<DashboardClient["rerunValues"]>().mockReturnValueOnce(pending.promise).mockResolvedValue({ state: "available", snapshot: previous });
  const restore = vi.spyOn(pdfs, "restorePdfRun");
  const preview = vi.spyOn(requests, "useRunStartInputPreview");
  const close = vi.fn();
  const unexpected = vi.fn(async () => { throw new Error("unexpected launch"); });
  const client = h.stubClient({ rerunValues: read, submitStartPlan: unexpected, executeCommand: unexpected, previewRerunWarnings: unexpected, ...overrides });
  const currentRead = vi.fn<DashboardClient["rerunValues"]>().mockResolvedValue({ state: "available", snapshot: previous });
  const replacement = { ...client, rerunValues: currentRead };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const blocked = Promise.withResolvers<void>();
  const suspended = vi.fn((): never => { throw blocked.promise; });
  function render(requestKey: number, { abandon = false, hide = false, rollover = false, refresh = false, swap = false, mismatched = false } = {}) {
    const catalog = abandon ? RUN_DIALOG_ONBOARDING_CATALOG : refresh ? [...RUN_DIALOG_PDF_CATALOG] : RUN_DIALOG_PDF_CATALOG;
    const clock = rollover ? { nowIso: "2026-08-04T17:05:00.000Z" } : {};
    const dialog = createElement(RunStartDialog, {
      open: true, actorId: h.ACTOR_ID, panelWorkflowId: pdf.workflowId, catalog, onOpenChange: close,
      rerun: { source: abandon ? { ...source } : source, oneClick },
    });
    root.render(createElement(ToastProvider, null, createElement(DashboardClientProvider, { client: swap ? replacement : client,
      children: createElement(FixtureCommandBinding, { actorId: mismatched ? "other-operator" : h.ACTOR_ID, requestKey, ...clock,
        children: createElement(Suspense, { fallback: "Launch hidden" }, dialog, abandon || hide ? createElement(suspended) : null) }) })));
  }
  function expectIdle() {
    assert.equal(close.mock.calls.length, 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Sample run: nothing runs/u);
    assert.equal(unexpected.mock.calls.length, 0);
  }
  return { render, pending, read, currentRead, restore, preview, expectIdle, close, suspended, unmount: () => root.unmount() };
}

const delayed = [
  { reply: "success", aba: false }, { reply: "sample", aba: false },
  { reply: "success", aba: true }, { reply: "sample", aba: true },
];

async function retryExpired(view: ReturnType<typeof scopedPdf>) {
  assert.equal(view.restore.mock.calls.length, 0);
  assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
  assert.equal(view.preview.mock.calls.at(-1)?.[0].pdfInput.draft, null);
  assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].pdfInput.picks, {});
  assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
  assert.equal(view.read.mock.calls.length, 1);
  view.expectIdle();
  const retry = h.buttons().find(button => h.buttonName(button) === "Retry");
  assert.ok(retry);
  await act(async () => retry.click());
  await settleAll();
  assert.equal(view.read.mock.calls.length, 2);
  assert.equal(view.restore.mock.calls.length, 1);
  assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
  assert.ok(document.querySelector(".launch-dialog"));
  view.expectIdle();
}

async function expireRead({ reply, aba }: typeof delayed[number], rollover: boolean) {
  const view = scopedPdf(true);
  try {
    await act(async () => view.render(0));
    assert.equal(view.read.mock.calls.length, 1);
    await act(async () => view.render(1, { rollover }));
    assert.equal(view.read.mock.calls.length, 1);
    if (aba) await act(async () => view.render(0));
    if (rollover) await act(async () => view.render(aba ? 0 : 1, { rollover: !aba, refresh: true }));
    assert.equal(view.read.mock.calls.length, 1);
    view.expectIdle();
    await act(async () => view.pending.resolve(reply === "sample" ? { state: "refused", code: "sample-run" } : { state: "available", snapshot: previous }));
    await settleAll();
    await retryExpired(view);
  } finally { act(view.unmount); }
}

it.each([true, false])("keeps an expired source attended across client replacement with oneClick %s", async oneClick => {
  const view = scopedPdf(oneClick);
  try {
    await act(async () => view.render(0));
    await act(async () => view.render(1));
    assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
    await act(async () => view.render(1, { swap: true, mismatched: true }));
    assert.equal(h.buttons().some(button => h.buttonName(button) === "Retry"), false);
    assert.equal(view.currentRead.mock.calls.length, 0);
    await act(async () => view.render(1, { swap: true }));
    await act(async () => view.pending.resolve({ state: "refused", code: "sample-run" }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 0);
    assert.equal(view.read.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].pdfInput.draft, null);
    view.expectIdle();
    const retry = h.buttons().find(button => h.buttonName(button) === "Retry");
    assert.ok(retry);
    await act(async () => retry.click());
    await settleAll();
    await act(async () => view.render(1, { swap: true, refresh: true }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 1);
    assert.equal(view.read.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    assert.ok(document.querySelector(".launch-dialog"));
    view.expectIdle();
  } finally { act(view.unmount); }
});

it.each(delayed)("requires explicit retry after day replacement with delayed $reply and ABA $aba", row => expireRead(row, false));

it.each(delayed)("keeps Retry through Today rollover and catalog refresh with delayed $reply and ABA $aba", row => expireRead(row, true));

it.each([
  { oneClick: false, reply: "success" }, { oneClick: false, reply: "sample" },
  { oneClick: true, reply: "success" }, { oneClick: true, reply: "sample" },
])("requires attended Retry after hidden $reply with oneClick $oneClick", async ({ oneClick, reply }) => {
  const view = scopedPdf(oneClick);
  try {
    await act(async () => view.render(0));
    assert.equal(view.read.mock.calls.length, 1);
    await act(async () => view.render(0, { hide: true }));
    assert.match(document.body.textContent ?? "", /Launch hidden/u);
    await act(async () => view.pending.resolve(reply === "sample" ? { state: "refused", code: "sample-run" } : { state: "available", snapshot: previous }));
    await settleAll();
    assert.match(document.body.textContent ?? "", /Launch hidden/u);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.equal(view.read.mock.calls.length, 1);
    view.expectIdle();
    await act(async () => view.render(0));
    await settleAll();
    assert.doesNotMatch(document.body.textContent ?? "", /Launch hidden|previous\.pdf/u);
    assert.ok(document.querySelector(".launch-dialog"));
    await retryExpired(view);
  } finally { act(view.unmount); }
});

it("restores the committed request while a replacement render is suspended", async () => {
  const view = scopedPdf(false);
  try {
    await act(async () => view.render(0));
    await act(async () => startTransition(() => view.render(1, { abandon: true })));
    assert.ok(view.suspended.mock.calls.length > 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Launch hidden/u);
    assert.equal(RUN_DIALOG_ONBOARDING_CATALOG.some(entry => entry.id === pdf.workflowId), false);
    await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleAll();
    assert.equal(view.restore.mock.calls.length, 1);
    await act(async () => view.render(0));
    assert.equal(view.read.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    view.expectIdle();
  } finally { act(view.unmount); }
});

it("keeps one outstanding one-click submission through Today rollover until its reply", async () => {
  const held = Promise.withResolvers<typeof h.APPLIED>();
  const execute = vi.fn(() => held.promise);
  const plan = vi.fn(async (request: unknown) => planFor(request));
  const view = scopedPdf(true, {
    executeCommand: execute, submitStartPlan: plan,
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: pdf.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }),
  });
  try {
    await act(async () => view.render(0));
    await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleLong();
    assert.equal(execute.mock.calls.length, 1);
    await act(async () => view.render(1, { rollover: true }));
    await act(async () => view.render(1, { rollover: true, refresh: true }));
    await settleAll();
    assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
    assert.equal(h.buttons().some(button => h.buttonName(button) === "Retry"), false);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].pdfInput.draft, null);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].pdfInput.picks, {});
    view.expectIdle();
    await act(async () => held.resolve(h.APPLIED));
    await settleLong();
    assert.deepEqual(view.close.mock.calls, [[false]]);
    assert.deepEqual([view.read.mock.calls.length, plan.mock.calls.length, execute.mock.calls.length], [1, 1, 1]);
  } finally { act(view.unmount); }
});

it.each([
  { phase: "warnings", replaced: false }, { phase: "plan", replaced: false },
  { phase: "warnings", replaced: true }, { phase: "plan", replaced: true },
])("rechecks one-click ownership after hidden $phase with replaced authority $replaced", async ({ phase, replaced }) => {
  const held = Promise.withResolvers<void>();
  const warnings = vi.fn<DashboardClient["previewRerunWarnings"]>(async request => {
    if (phase === "warnings") await held.promise;
    return RerunWarningWireSchema.parse({ workflowId: pdf.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } });
  });
  const plan = vi.fn(async (request: unknown) => {
    if (phase === "plan") await held.promise;
    return planFor(request);
  });
  const execute = vi.fn(async () => h.APPLIED);
  const view = scopedPdf(true, { previewRerunWarnings: warnings, submitStartPlan: plan, executeCommand: execute });
  try {
    await act(async () => view.render(0));
    await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleLong();
    const plans = phase === "plan" ? 1 : 0;
    assert.deepEqual([warnings.mock.calls.length, plan.mock.calls.length], [1, plans]);
    await act(async () => view.render(0, { hide: true }));
    assert.match(document.body.textContent ?? "", /Launch hidden/u);
    await act(async () => held.resolve());
    await settleAll();
    assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [plans, 0]);
    await act(async () => view.render(replaced ? 1 : 0));
    await settleLong();
    assert.deepEqual([view.read.mock.calls.length, warnings.mock.calls.length], [1, 1]);
    if (replaced) {
      assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
      assert.equal(plan.mock.calls.length, plans);
      assert.equal(execute.mock.calls.length, 0);
      view.expectIdle();
    } else {
      assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [1, 1]);
      assert.deepEqual(view.close.mock.calls, [[false]]);
    }
  } finally { act(view.unmount); }
});
