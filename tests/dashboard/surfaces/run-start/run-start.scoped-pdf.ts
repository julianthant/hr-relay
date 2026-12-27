import assert from "node:assert/strict";
import { createElement, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { RunStartDialog } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import * as requests from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import * as pdfs from "../../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RUN_DIALOG_ONBOARDING_CATALOG, RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { h, servedIn, snapshot } from "./run-start.dialog-plan.js";

const pdf = servedIn(RUN_DIALOG_PDF_CATALOG);
const source = RUN_DIALOG_RERUN_SOURCE;
const artifact = { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: 12, sha256: "b".repeat(64) };
const previous = RerunValuesSnapshotSchema.parse({
  ...snapshot, steps: [],
  source: { ...snapshot.source, workflow: pdf.workflowId, descriptorVersion: pdf.version, outcome: "done" },
  sourceInput: { state: "available", value: { document: artifact, fileName: "previous.pdf", extractWithOcr: false, form: "w4" } },
});
type Reply = Awaited<ReturnType<DashboardClient["rerunValues"]>>;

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
  const blocked = Promise.withResolvers<void>();
  const suspended = vi.fn((): never => { throw blocked.promise; });
  function render(requestKey: number, { open = true, actorId = h.ACTOR_ID, oneClick = defaultOneClick,
    abandon = false, hide = false, rollover = false, refresh = false, swap = false, mismatched = false } = {}) {
    const catalog = abandon ? RUN_DIALOG_ONBOARDING_CATALOG : refresh ? [...RUN_DIALOG_PDF_CATALOG] : RUN_DIALOG_PDF_CATALOG;
    const clock = rollover ? { nowIso: "2026-08-04T17:05:00.000Z" } : {};
    const dialog = createElement(RunStartDialog, {
      open, actorId, panelWorkflowId: pdf.workflowId, catalog, onOpenChange: close,
      rerun: { source: abandon ? { ...source } : source, oneClick },
    });
    root.render(createElement(ToastProvider, null, createElement(DashboardClientProvider, { client: swap ? replacement : client,
      children: createElement(FixtureCommandBinding, { actorId: mismatched ? "other-operator" : actorId, requestKey, ...clock,
        children: createElement(Suspense, { fallback: "Launch hidden" }, dialog, abandon || hide ? createElement(suspended) : null) }) })));
  }
  function expectIdle() {
    assert.equal(close.mock.calls.length, 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Sample run: nothing runs/u);
    assert.equal(unexpected.mock.calls.length, 0);
  }
  return { render, pending, read, currentRead, restore, preview, expectIdle, close, suspended, unmount: () => root.unmount() };
}

export { artifact, pdf, previous, scopedPdf, source, type Reply };
