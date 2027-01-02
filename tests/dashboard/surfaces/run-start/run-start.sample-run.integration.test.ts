// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler, useLayoutEffect, type ReactNode } from "react";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import type { DashboardAccess } from "../../../../src/dashboard/state/dashboard-access-model.js";
import { useRunLaunch } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_RERUN_SOURCE, runDialogUpload } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FIXTURE_LAUNCH_SETTINGS } from "../../../support/fixtures/dashboard/fixture-settings.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-bootstrap.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { typed, servedIn, settleAll, settleLong, snapshot, planFor } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

it("refuses a Rerun of a sample run with a toast and closes, never planning", async () => {
  const planned: unknown[] = [];
  await h.openDialog(h.stubClient({
    rerunValues: async () => ({ state: "refused", code: "sample-run" }),
    submitStartPlan: async input => { planned.push(input); throw new Error("unexpected plan"); },
  }), { workflows: h.WORKFLOWS, panelWorkflowId: h.WORKFLOW_ID, rerunSource: { runId: RunIdSchema.parse("5a000000-0000-4000-8000-000000000009"), expectedVersion: PositiveIntSchema.parse(3) } });
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent), ["Sample run: nothing runs"]);
  assert.equal(h.closed.at(-1), false);
  assert.deepEqual(planned, []);
});

const SAMPLE_REASON = "Synthetic sample reason.";
const sampleRows = () => [...document.querySelectorAll('[aria-label="Check results"] .ds-run-row')].map(row => row.textContent);
const SAMPLE_NOTICE = ["Sample dashboard is read-only."];
const EXPIRED_PLAN = CommandResultSchema.parse({
  state: "rejected", commandId: "3a000000-0000-4000-8000-000000000003", code: "RUN_START_PLAN_EXPIRED", message: "The plan expired.",
});
const dialogNotices = () => [...document.querySelectorAll('.launch-dialog [role="alert"]')].map(notice => notice.textContent);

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
  assert.deepEqual(sampleRows(), ["Not checked"]);
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(dialog.text().includes(SAMPLE_REASON), false);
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
  assert.deepEqual(sampleRows(), ["Not checked"]);
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(dry.text().includes(SAMPLE_REASON), false);
  assert.deepEqual([planned.mock.calls, executed.mock.calls, prepare.mock.calls], [[], [], []]);
  assert.equal(h.buttons().some(button => ["Check again", "Retry"].includes(h.buttonName(button))), false);
});

function unsentCommands() {
  const planned = vi.fn(async (input: unknown) => planFor(input));
  const executed = vi.fn(async () => h.APPLIED);
  const prepare = vi.fn(async () => { throw new Error("unexpected readiness command"); });
  return {
    served: { submitStartPlan: planned, executeCommand: executed, rerunPreflight: prepare },
    assertNone: () => assert.deepEqual([planned.mock.calls, executed.mock.calls, prepare.mock.calls], [[], [], []]),
  };
}

it.each([false, true])("explains sample access only on the blocked final stage and clears it with access, rerun = %s", async rerun => {
  let access: DashboardAccess = "sample";
  const commands = unsentCommands();
  const stages: (string | null)[] = [];
  const recordStage = () => {
    const rail = document.querySelector('[aria-label="Run configuration path"]');
    if (rail) stages.push(rail.querySelector('[aria-current="step"] button')?.getAttribute("aria-label") ?? null);
  };
  const dialog = await h.openDialog(h.stubClient({ ...commands.served, rerunValues: async () => ({ state: "available", snapshot }) }),
    { workflows: [typed], panelWorkflowId: typed.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) },
    undefined, child => createElement(Profiler, { id: "Start", onRender: recordStage },
      createElement(DashboardAccessContext.Provider, { value: access }, child)));
  await settleAll();
  assert.equal(stages[0], rerun ? "1 Steps" : "1 Input");
  if (!rerun) await dialog.type(h.TYPED);
  assert.deepEqual(dialogNotices(), []);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(dialog.disabled("Start live run"), true);
  await dialog.press("Start live run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  await dialog.press(rerun ? "1 Steps" : "1 Input");
  assert.deepEqual(dialogNotices(), []);
  await dialog.press("Next");
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  const transitions = [
    ["unavailable", ["Dashboard environment is unavailable."]],
    ["loading", []],
    ["sample", SAMPLE_NOTICE],
    ["installed", []],
  ] as const;
  for (const [next, notices] of transitions) {
    access = next;
    await dialog.rerender({});
    assert.deepEqual(dialogNotices(), notices, next);
    assert.equal(dialog.disabled("Start live run"), next !== "installed", next);
  }
  assert.equal(stages.includes(null), false);
  commands.assertNone();
});

it("drops the sample explanation when another workflow is picked and restores it on that workflow's final stage", async () => {
  const other = { ...typed, workflowId: "work-study", label: "Work-Study" };
  const commands = unsentCommands();
  const dialog = await h.openDialog(h.stubClient(commands.served), { workflows: [typed, other], panelWorkflowId: typed.workflowId },
    undefined, child => createElement(DashboardAccessContext.Provider, { value: "sample" }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  await dialog.press(other.label);
  await settleAll();
  assert.equal(dialog.stage(), "Input");
  assert.deepEqual(dialogNotices(), []);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  commands.assertNone();
});

it.each([
  { proof: "access", access: "sample", startNotices: [] },
  { proof: "readiness", access: "installed", startNotices: SAMPLE_NOTICE },
] as const)("explains the customized step where sample $proof blocks progress", async ({ proof, access: opened, startNotices }) => {
  let access: DashboardAccess = opened;
  const commands = unsentCommands();
  const dialog = await h.openDialog(h.stubClient({ ...commands.served,
    readPreflight: async () => ({ state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON }),
  }), { workflows: [typed], panelWorkflowId: typed.workflowId }, undefined,
  child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await dialog.press("Customize steps");
  await settleAll();
  assert.deepEqual(sampleRows(), ["Not checked"]);
  assert.deepEqual(dialogNotices(), startNotices);
  assert.equal(dialog.disabled("Next"), proof === "readiness");
  if (proof === "readiness") {
    access = "loading";
    await dialog.rerender({});
    assert.deepEqual(sampleRows(), ["Not checked"]);
    assert.deepEqual(dialogNotices(), []);
  }
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  assert.deepEqual(dialogNotices(), proof === "readiness" ? [] : SAMPLE_NOTICE);
  assert.equal(dialog.disabled("Start live run"), true);
  access = opened;
  await dialog.rerender({});
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  commands.assertNone();
});

it("keeps a failed check ahead of the sample explanation", async () => {
  let report = h.readiness([{ check: "config.valid", status: "fail" }]);
  const commands = unsentCommands();
  const dialog = await h.openDialog(h.stubClient({ ...commands.served, readPreflight: async () => report }),
    { workflows: [typed], panelWorkflowId: typed.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: "sample" }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.match(document.querySelector(".launch-dialog footer")?.textContent ?? "", /1 check failed/u);
  assert.deepEqual(dialogNotices(), []);
  await dialog.rerender({ hidden: true });
  report = h.READY;
  await dialog.rerender({});
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  commands.assertNone();
});

it("keeps the rebuilt plan message on the final stage and explains sample readiness on the stage before it", async () => {
  let report: Awaited<ReturnType<DashboardClient["readPreflight"]>> = h.READY;
  const planned = vi.fn(async () => h.planResponse("5a000000-0000-4000-8000-000000000001"));
  const executed = vi.fn(async () => EXPIRED_PLAN);
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => report, submitStartPlan: planned, executeCommand: executed }));
  const footer = () => document.querySelector(".launch-dialog footer")?.textContent ?? "";
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await dialog.press("Customize steps");
  await dialog.press("Next");
  await dialog.press("Start run");
  await vi.waitFor(async () => {
    await h.settle();
    assert.match(footer(), /The plan expired and was rebuilt\. Review it again\./u);
  });
  const sent = [planned.mock.calls.length, executed.mock.calls.length];
  await dialog.rerender({ hidden: true });
  report = { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON };
  await dialog.rerender({});
  assert.equal(dialog.stage(), "Steps");
  assert.equal(dialog.disabled("Start run"), true);
  assert.match(footer(), /The plan expired and was rebuilt\. Review it again\./u);
  await dialog.press("2 Start");
  assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Next"), true);
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(dialog.text().includes(SAMPLE_REASON), false);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length], sent);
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

it("asks for the missing form before giving the sample explanation", async () => {
  let access: DashboardAccess = "installed";
  const commands = unsentCommands();
  const dialog = await h.openDialog(h.stubClient({ ...commands.served, uploadOcrSource: runDialogUpload }),
    { workflows: [pdfWorkflow], panelWorkflowId: pdfWorkflow.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await settleAll();
  await attachPdf();
  await dialog.press("Next");
  access = "sample";
  await dialog.rerender({});
  assert.equal(dialog.stage(), "Start");
  assert.match(document.querySelector(".launch-dialog footer")?.textContent ?? "", /Pick Form\./u);
  assert.deepEqual(dialogNotices(), []);
  const form = document.querySelector<HTMLInputElement>('input[type="radio"][value="w4"]');
  assert.ok(form);
  await act(async () => form.click());
  await settleAll();
  assert.deepEqual(dialogNotices(), SAMPLE_NOTICE);
  assert.equal(launchEnabled(), false);
  commands.assertNone();
});

async function openOcrDialog(rerun: boolean) {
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
  const render = async (hidden: boolean, next: "installed" | "unavailable", response = answer) => {
    access = next;
    answer = response;
    await dialog.rerender({ hidden });
  };
  return { dialog, commits, provider, planned, render };
}

it.each([false, true])("keeps an OCR launch blocked after environment recovery until the new provider check answers, rerun = %s", async rerun => {
  const { dialog, commits, provider, planned, render } = await openOcrDialog(rerun);
  const checked = provider.mock.calls.length;
  commits.length = 0;
  await render(false, "unavailable");
  assert.equal(launchEnabled(), false);
  assert.equal(provider.mock.calls.length, checked);
  const held = Promise.withResolvers<typeof FIXTURE_CHATGPT_OCR_AVAILABLE>();
  await render(false, "installed", held.promise);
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

it.each([false, true])("requires fresh OCR on the first commit after Settings and ignores late replies, rerun = %s", async rerun => {
  const { dialog, commits, provider, planned, render } = await openOcrDialog(rerun);
  const checked = provider.mock.calls.length;
  await render(true, "installed");
  await render(true, "unavailable");
  await render(true, "installed");
  assert.equal(provider.mock.calls.length, checked);
  const old = Promise.withResolvers<typeof FIXTURE_CHATGPT_OCR_AVAILABLE>();
  commits.length = 0;
  await render(false, "installed", old.promise);
  assert.deepEqual(commits, [false]);
  assert.equal(launchEnabled(), false);
  assert.equal(provider.mock.calls.length, checked + 1);
  await render(true, "installed");
  const current = Promise.withResolvers<typeof FIXTURE_CHATGPT_OCR_AVAILABLE>();
  commits.length = 0;
  await render(false, "installed", current.promise);
  assert.deepEqual(commits, [false]);
  await act(async () => old.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE));
  await settleAll();
  assert.equal(launchEnabled(), false);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.equal(provider.mock.calls.length, checked + 2);
  await act(async () => current.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE));
  await settleAll();
  assert.equal(launchEnabled(), true, dialog.text());
  assert.equal(provider.mock.calls.length, checked + 2);
  assert.deepEqual(planned.mock.calls, []);
});

it("drops denied and interrupted one-click intent before the dialog mounts", async () => {
  let controller: ReturnType<typeof useRunLaunch> | undefined;
  function Probe({ settings }: { settings: boolean }) {
    controller = useRunLaunch(false, "main", undefined, settings);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (value: "unavailable" | "installed", settings = false) => act(async () => {
    root.render(createElement(DashboardAccessContext.Provider, { value }, createElement(Probe, { settings })));
  });
  const open = () => act(async () => controller?.openRerun(RUN_DIALOG_RERUN_SOURCE, undefined, true));
  try {
    await render("unavailable");
    await open();
    await render("installed");
    assert.equal(controller?.open, true);
    assert.deepEqual(controller?.rerunSource, RUN_DIALOG_RERUN_SOURCE);
    assert.equal(controller?.rerunInOneClick, false);
    await open();
    assert.equal(controller?.rerunInOneClick, true);
    await render("unavailable");
    await render("installed");
    assert.equal(controller?.rerunInOneClick, false);
    await open();
    await render("installed", true);
    await render("installed");
    assert.equal(controller?.rerunInOneClick, false);
  } finally {
    await act(async () => root.unmount());
  }
});

const finished = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, outcome: "done" } });

const interruptions = ["unavailable", "sample", "source", "readiness", "Settings", "plan"] as const;

async function interruptRerun(phase: typeof interruptions[number] | "cancel") {
  let access: "installed" | "unavailable" | "sample" = phase === "unavailable" || phase === "sample" ? phase : "installed";
  const pending = Promise.withResolvers<void>();
  const source = vi.fn<DashboardClient["rerunValues"]>(async () => {
    if (phase !== "readiness" && phase !== "plan") await pending.promise;
    return { state: "available" as const, snapshot: finished };
  });
  const readiness = vi.fn(async () => {
    if (phase === "readiness") await pending.promise;
    return h.READY;
  });
  const planned = vi.fn(async (request: unknown) => {
    if (phase === "plan") await pending.promise;
    return planFor(request);
  });
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({
    rerunValues: source, readPreflight: readiness, submitStartPlan: planned, executeCommand: executed,
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: typed.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }),
  }), { workflows: [typed], panelWorkflowId: typed.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true },
  undefined, child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await settleLong();
  assert.equal(source.mock.calls.length, 1);
  assert.ok(readiness.mock.calls.length > 0);
  const expectedPlans = phase === "plan" ? 1 : 0;
  assert.equal(planned.mock.calls.length, expectedPlans);
  if (phase === "Settings") await dialog.rerender({ hidden: true });
  else if (phase === "cancel") await dialog.rerender({ open: false });
  else if (access === "installed") {
    access = "unavailable";
    await dialog.rerender({});
  }
  access = "installed";
  if (phase !== "cancel") await dialog.rerender({});
  await act(async () => pending.resolve());
  await settleLong();
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length], [expectedPlans, 0]);
  if (phase === "cancel") {
    assert.equal(document.querySelector(".launch-dialog") === null, true);
    return;
  }
  if (dialog.stage() === "Steps") await dialog.press("Next");
  assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Start live run"), false);
  await dialog.press("Start live run");
  await settleLong();
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length], [1, 1]);
}

it.each(interruptions)("requires explicit review after interrupting one-click Rerun at %s", async phase => {
  await interruptRerun(phase);
});

it("keeps a cancelled one-click Rerun closed when its source arrives", async () => {
  await interruptRerun("cancel");
});

it("never prepares missing readiness in an unconfirmed environment", async () => {
  const prepare = vi.fn(async () => { throw new Error("unexpected readiness command"); });
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => ({ state: "unavailable", reason: "Synthetic readiness unavailable." }),
    launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
    preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
    rerunPreflight: prepare,
  }), undefined, undefined, child => createElement(DashboardAccessContext.Provider, { value: "unavailable" }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(h.buttons().some(button => ["Check again", "Retry"].includes(h.buttonName(button))), false);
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
