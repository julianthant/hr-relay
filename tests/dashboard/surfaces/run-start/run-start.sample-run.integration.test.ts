// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect, type ReactNode } from "react";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { afterEach, it, vi } from "vitest";
import { PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FIXTURE_EDITABLE_SETTINGS } from "../../../support/fixtures/dashboard/fixture-settings.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-bootstrap.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { typed, servedIn, settleAll, snapshot, planFor } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

it("refuses a Rerun of a sample run with a toast and closes, never planning", async () => {
  const planned: unknown[] = [];
  await h.openDialog(h.stubClient({
    rerunValues: async () => ({ state: "refused", code: "sample-run" }),
    submitStartPlan: async input => { planned.push(input); throw new Error("unexpected plan"); },
  }), { workflows: h.WORKFLOWS, panelWorkflowId: h.WORKFLOW_ID, rerunSource: { runId: RunIdSchema.parse("5a000000-0000-4000-8000-000000000009"), expectedVersion: PositiveIntSchema.parse(3) } });
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent), ["Sample run: nothing runs."]);
  assert.equal(h.closed.at(-1), false);
  assert.deepEqual(planned, []);
});

const SAMPLE_REASON = "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run.";

it.each([false, true])("keeps both launch modes blocked in a sample, rerun = %s", async rerun => {
  const planned = vi.fn(async () => h.planResponse("5a000000-0000-4000-8000-000000000001"));
  const executed = vi.fn(async () => h.APPLIED);
  const prepare = vi.fn(async () => { throw new Error("unexpected readiness command"); });
  const client = h.stubClient({ readPreflight: async () => ({ state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON }),
    rerunPreflight: prepare, submitStartPlan: planned, executeCommand: executed });
  const open = async (dryRun = false) => {
    const drySnapshot = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, dryRun } });
    const dialog = await h.openDialog({ ...client, rerunValues: async () => ({ state: "available", snapshot: drySnapshot }) }, {
      workflows: [typed], panelWorkflowId: typed.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) });
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    if (!rerun) await dialog.type(h.TYPED);
    await dialog.press("Next");
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    return dialog;
  };
  const dialog = await open();
  assert.ok(dialog.text().includes(SAMPLE_REASON), dialog.text());
  assert.equal(dialog.disabled("Start live run"), true);
  await dialog.press("Start live run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  let dry = dialog;
  if (rerun) {
    await h.cleanup();
    dry = await open(true);
  } else {
    const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
    assert.ok(toggle);
    await act(async () => { toggle.click(); });
  }
  assert.equal(dry.disabled("Start dry run"), true);
  await dry.press("Start dry run");
  assert.ok(dry.text().includes(SAMPLE_REASON), dry.text());
  assert.deepEqual([planned.mock.calls, executed.mock.calls, prepare.mock.calls], [[], [], []]);
  assert.equal(h.buttons().some(button => ["Check again", "Retry"].includes(h.buttonName(button))), false);
});

it.each([false, true])("blocks launch with installed readiness until environment recovery, rerun = %s", async rerun => {
  let access: "unavailable" | "installed" = "unavailable";
  const planned = vi.fn(async (input: unknown) => planFor(input));
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({
    rerunValues: async () => ({ state: "available", snapshot: RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, dryRun: true } }) }),
    submitStartPlan: planned, executeCommand: executed,
  }), { workflows: [typed], panelWorkflowId: typed.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) },
  undefined, child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  if (!rerun) await dialog.type(h.TYPED);
  await dialog.press("Next");
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  const label = rerun ? "Start dry run" : "Start live run";
  assert.equal(dialog.disabled(label), true);
  await dialog.press(label);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.match(dialog.text(), /Dashboard environment is unavailable/u);
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
  access = "installed";
  await dialog.rerender({});
  assert.equal(dialog.disabled(label), false);
  access = "unavailable";
  await dialog.rerender({});
  assert.equal(dialog.disabled(label), true);
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
});

const pdfWorkflow = servedIn(RUN_DIALOG_PDF_CATALOG);
const pdfArtifact = { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: 12, sha256: "b".repeat(64) };
const pdfSnapshot = RerunValuesSnapshotSchema.parse({ ...snapshot, steps: [],
  sourceInput: { state: "available", value: { document: pdfArtifact, fileName: "one.pdf", readingId: "00000000-0000-4000-8000-0000000000ff", extractWithOcr: true, form: "w4" } },
  source: { ...snapshot.source, outcome: "done", workflow: pdfWorkflow.workflowId, descriptorVersion: pdfWorkflow.version } });

async function attachPdf() {
  const bytes = new TextEncoder().encode("%PDF one"), file = new File([bytes], "one.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await settleAll();
}

function AccessCommits({ access, onCommit, children }: { access: "installed" | "unavailable"; onCommit: () => void; children: ReactNode }) {
  useLayoutEffect(() => { onCommit(); });
  return createElement(DashboardAccessContext.Provider, { value: access }, children);
}

const launchEnabled = () => h.buttons().some(button => /^Start .*run$/u.test(h.buttonName(button)) && !button.disabled && button.getAttribute("data-disabled") === null);

it.each([false, true])("keeps an OCR launch blocked after environment recovery until the new provider check answers, rerun = %s", async rerun => {
  let access: "unavailable" | "installed" = "installed";
  let answer = Promise.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE);
  const commits: boolean[] = [];
  const provider = vi.fn<DashboardClient["checkChatGptAccount"]>((_signal, options) => {
    assert.equal(options?.fresh, true);
    return answer;
  });
  const planned = vi.fn(async (input: unknown) => planFor(input));
  const dialog = await h.openDialog(h.stubClient({
    checkChatGptAccount: provider, submitStartPlan: planned,
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z", artifact: { ...pdfArtifact, bytes: request.bytes.length } }),
    rerunValues: async () => ({ state: "available", snapshot: pdfSnapshot }),
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: pdfWorkflow.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }),
  }), { workflows: [pdfWorkflow], panelWorkflowId: pdfWorkflow.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) },
  undefined, children => createElement(AccessCommits, { access, onCommit: () => commits.push(launchEnabled()), children }));
  await settleAll();
  if (!rerun) await attachPdf();
  await dialog.press("Next");
  if (!rerun) {
    const form = document.querySelector<HTMLInputElement>('input[type="radio"][value="w4"]');
    assert.ok(form);
    await act(async () => form.click());
  }
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.equal(launchEnabled(), true, dialog.text());
  const checked = provider.mock.calls.length;
  commits.length = 0;
  access = "unavailable";
  await dialog.rerender({});
  assert.equal(launchEnabled(), false);
  assert.equal(provider.mock.calls.length, checked);
  const held = Promise.withResolvers<typeof FIXTURE_CHATGPT_OCR_AVAILABLE>();
  answer = held.promise;
  access = "installed";
  await dialog.rerender({});
  assert.deepEqual(commits, [false, false]);
  assert.equal(launchEnabled(), false);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.equal(provider.mock.calls.length, checked + 1);
  assert.deepEqual(planned.mock.calls, []);
  await act(async () => held.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE));
  await settleAll();
  assert.equal(launchEnabled(), true, dialog.text());
  assert.equal(provider.mock.calls.length, checked + 1);
});

it("never prepares missing readiness in an unconfirmed environment", async () => {
  const prepare = vi.fn(async () => { throw new Error("unexpected readiness command"); });
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => ({ state: "unavailable", reason: "Synthetic readiness unavailable." }),
    editableSettings: async () => FIXTURE_EDITABLE_SETTINGS,
    preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
    rerunPreflight: prepare,
  }), undefined, undefined, child => createElement(DashboardAccessContext.Provider, { value: "unavailable" }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Check again"), false);
  assert.deepEqual(prepare.mock.calls, []);
});

it("does not dispatch an approved dry-run plan after installed access becomes unavailable", async () => {
  let access: "installed" | "unavailable" = "installed";
  const pending = Promise.withResolvers<ReturnType<typeof planFor>>();
  const planned = vi.fn((input: unknown) => {
    const plan = planFor(input);
    return pending.promise.then(() => plan);
  });
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: planned, executeCommand: executed }),
    { workflows: [typed], panelWorkflowId: typed.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
  assert.ok(toggle);
  await act(async () => toggle.click());
  await dialog.press("Start dry run");
  assert.equal(planned.mock.calls.length, 1);
  access = "unavailable";
  await dialog.rerender({});
  await act(async () => pending.resolve(planFor(planned.mock.calls[0]?.[0])));
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.equal(dialog.disabled("Start dry run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual(executed.mock.calls, []);
  access = "installed";
  await dialog.rerender({});
  assert.equal(dialog.disabled("Start dry run"), false);
  await dialog.press("Start dry run");
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.equal(executed.mock.calls.length, 1);
});
