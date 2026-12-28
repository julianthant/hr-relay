// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, startTransition, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { suspendedRender } from "./run-start.suspense.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { RunStartDialog } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { afterEach, it, vi } from "vitest";
import { createRowStore, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import * as requests from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import * as pdfs from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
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

type RenderOptions = {
  open?: boolean; actorId?: string; oneClick?: boolean;
  abandon?: boolean; hide?: boolean; rollover?: boolean; refresh?: boolean;
  swap?: boolean; mismatched?: boolean; newDayState?: boolean;
};

function scopedPdf(defaultOneClick: boolean, overrides: Partial<DashboardClient> = {}) {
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
  const suspended = suspendedRender();
  function render(requestKey: number, { open = true, actorId = h.ACTOR_ID, oneClick = defaultOneClick,
    abandon, hide, rollover, refresh, swap, mismatched, newDayState }: RenderOptions = {}) {
    const catalog = abandon ? RUN_DIALOG_ONBOARDING_CATALOG : refresh ? [...RUN_DIALOG_PDF_CATALOG] : RUN_DIALOG_PDF_CATALOG;
    const clock = rollover ? { nowIso: "2026-08-04T17:05:00.000Z" } : {};
    const dialog = createElement(RunStartDialog, {
      open, actorId, panelWorkflowId: pdf.workflowId, catalog, onOpenChange: close,
      rerun: { source: abandon ? { ...source } : source, oneClick },
    });
    root.render(createElement(ToastProvider, null, createElement(DashboardClientProvider, { client: swap ? replacement : client,
      children: createElement(FixtureCommandBinding, { actorId: mismatched ? "other-operator" : actorId, requestKey, ...clock,
        ...(newDayState ? { rows: createRowStore() } : {}),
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
    await act(async () => startTransition(() => view.render(1, { rollover: true, open: false, hide: true })));
    assert.ok(view.suspended.mock.calls.length > 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Launch hidden/u);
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

async function revealOneClick(phase: string, reveal: "current" | "closed" | "replaced") {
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
    await act(async () => view.render(reveal === "replaced" ? 1 : 0, { open: reveal !== "closed", newDayState: true }));
    await settleLong();
    assert.deepEqual([view.read.mock.calls.length, warnings.mock.calls.length], [1, 1]);
    if (reveal === "closed") {
      assert.ok(!document.querySelector(".launch-dialog"));
      assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [plans, 0]);
      view.expectIdle();
    } else if (reveal === "replaced") {
      assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
      assert.equal(plan.mock.calls.length, plans);
      assert.equal(execute.mock.calls.length, 0);
      view.expectIdle();
    } else {
      assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [1, 1]);
      assert.deepEqual(view.close.mock.calls, [[false]]);
    }
  } finally {
    await act(async () => view.unmount());
    vi.restoreAllMocks();
  }
}

it.each(["warnings", "plan"])("resumes hidden one-click %s only for a fresh binding on the same open scope", async phase => {
  await revealOneClick(phase, "current");
  await revealOneClick(phase, "replaced");
  await revealOneClick(phase, "closed");
});

function retryButton() {
  return h.buttons().find(button => h.buttonName(button) === "Retry");
}

async function retry() {
  const button = retryButton();
  assert.ok(button);
  await act(async () => button.click());
  await settleAll();
}

it.each(["ready", "expired"])("retires the %s rerun when both actor and binding change until a new open", async phase => {
  const view = scopedPdf(phase === "expired");
  const actorId = "other-operator";
  try {
    await act(async () => view.render(0));
    if (phase === "ready") {
      await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
      await settleAll();
      assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
      assert.equal(view.preview.mock.calls.at(-1)?.[0].draft.browserMode, "headless");
    } else {
      await act(async () => view.render(1));
      assert.ok(retryButton());
    }
    await act(async () => view.render(2, { actorId }));
    await act(async () => view.render(2, { actorId, refresh: true, swap: true }));
    if (phase === "expired") await act(async () => view.pending.resolve({ state: "refused", code: "sample-run" }));
    await settleAll();
    assert.equal(retryButton() === undefined, true);
    assert.equal(document.body.textContent?.includes(source.label), false);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].pdfInput.draft, null);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].draft.browserMode, "headed");
    await act(async () => view.render(0));
    assert.equal(retryButton() === undefined, true);
    assert.deepEqual([view.read.mock.calls.length, view.currentRead.mock.calls.length], [1, 0]);
    assert.equal(view.restore.mock.calls.length, phase === "ready" ? 1 : 0);
    view.expectIdle();
    await act(async () => view.render(2, { actorId, open: false, swap: true }));
    await act(async () => view.render(2, { actorId, oneClick: false, swap: true }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    assert.ok(document.querySelector(".launch-dialog"));
    view.expectIdle();
  } finally { act(view.unmount); }
});

it.each([true, false])("keeps a failed attended Retry latched through catalog and service refresh with oneClick %s", async oneClick => {
  const view = scopedPdf(oneClick);
  try {
    await act(async () => view.render(0));
    const key = oneClick ? 1 : 0;
    if (oneClick) await act(async () => view.render(key));
    else await act(async () => view.pending.reject(new Error("initial failure")));
    view.read.mockRejectedValueOnce(new Error("read failed"));
    await retry();
    assert.match(document.body.textContent ?? "", /Could not load the earlier run/u);
    await act(async () => view.render(key, { refresh: true }));
    assert.equal(view.read.mock.calls.length, 2);
    await act(async () => view.render(key, { swap: true, refresh: true }));
    if (oneClick) await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleAll();
    assert.equal(view.currentRead.mock.calls.length, 0);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    view.expectIdle();
    await retry();
    assert.equal(view.currentRead.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 1);
    assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, previous);
    view.expectIdle();
  } finally { act(view.unmount); }
});

it("keeps one-click expiry through an abandoned close and catalog refresh", async () => {
  const view = scopedPdf(true);
  try {
    await act(async () => view.render(0));
    await act(async () => view.render(1));
    assert.ok(retryButton());
    await act(async () => startTransition(() => view.render(1, { open: false, hide: true })));
    assert.ok(view.suspended.mock.calls.length > 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Launch hidden/u);
    await act(async () => view.render(1, { refresh: true }));
    await act(async () => view.pending.resolve({ state: "available", snapshot: previous }));
    await settleAll();
    assert.equal(view.read.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.ok(retryButton());
    view.expectIdle();
    await retry();
    assert.equal(view.read.mock.calls.length, 2);
    assert.equal(view.restore.mock.calls.length, 1);
    view.expectIdle();
  } finally { act(view.unmount); }
});

it.each(["protected", "identity"])("never offers Retry for a %s failure after rollover", async failure => {
  const view = scopedPdf(false);
  const invalid = RerunValuesSnapshotSchema.parse(failure === "protected"
    ? { ...previous, sourceInput: { state: "unavailable", reason: "protected" } }
    : { ...previous, source: { ...previous.source, version: previous.source.version + 1 } });
  try {
    await act(async () => view.render(0));
    await act(async () => view.pending.resolve({ state: "available", snapshot: invalid }));
    await settleAll();
    assert.ok(document.querySelector(".launch-dialog"));
    assert.ok(!retryButton());
    const message = document.querySelector(".launch-content")?.textContent;
    assert.ok(message);
    await act(async () => view.render(1, { rollover: true }));
    await settleAll();
    assert.ok(!retryButton());
    assert.equal(document.querySelector(".launch-content")?.textContent, message);
    assert.equal(view.read.mock.calls.length, 1);
    assert.equal(view.restore.mock.calls.length, 0);
    assert.equal(view.preview.mock.calls.at(-1)?.[0].snapshot, null);
    view.expectIdle();
  } finally { act(view.unmount); }
});
