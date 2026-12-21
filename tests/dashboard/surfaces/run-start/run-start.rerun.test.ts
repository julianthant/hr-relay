// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { prefillRerun } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { readLaunchRecovery } from "../../../../src/dashboard/surfaces/run-start/run-launch-recovery.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { RUN_DIALOG_REFERENCE_READS } from "../../../support/fixtures/dashboard/run-dialog-reference-fixtures.js";
import { RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_REFERENCE_CATALOG, RUN_DIALOG_RERUN_SOURCE, runDialogRerunSnapshot } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { h, descriptor, typed, servedIn, snapshot, settleAll, settleLong, planFor } from "./run-start.dialog-plan.js";

afterEach(h.cleanup);

const finished = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, outcome: "done" } });
const drawn = () => document.querySelector(".launch-dialog") !== null;
async function openOneClick(served: Partial<DashboardClient>, extra: Readonly<{ rerunInOneClick?: boolean; workflow?: RunStartWorkflow; source?: typeof snapshot; warns?: boolean }> = {}) {
  const { rerunInOneClick = true, workflow = typed, source = finished, warns = false } = extra;
  const plans: StartPlanRequest[] = [], commands: unknown[] = [], drawnAtCommand: boolean[] = [], applied: string[] = [];
  const dialog = await h.openDialog(h.stubClient({
    submitStartPlan: async request => { plans.push(StartPlanRequestSchema.parse(request)); return planFor(request); },
    executeCommand: async command => { commands.push(command); drawnAtCommand.push(drawn()); return h.APPLIED; },
    rerunValues: async () => ({ state: "available", snapshot: source }),
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: workflow.workflowId, rerun: { source: RerunWarningRequestSchema.parse(request).source, warningDigest: h.HASH,
      warnings: warns ? [{ nodeId: workflow.steps[0].key, taskId: "ucpath/save-row", system: "ucpath", businessKeyDigest: h.HASH, writeIntentId: "d1000000-0000-4000-8000-000000000001", evidenceDigest: h.HASH }] : [] } }),
    ...served,
  }), { workflows: [workflow], panelWorkflowId: workflow.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick }, workflowId => applied.push(workflowId));
  return { dialog, plans, commands, drawnAtCommand, applied };
}

function assertDryRepeatWarning() {
  const warning = document.querySelector('[aria-label="Repeat transaction warning"]');
  assert.ok(warning);
  assert.match(warning.textContent ?? "", /These transactions were already submitted/u);
  assert.match(warning.textContent ?? "", /This dry run previews transactions without submitting them\./u);
  assert.doesNotMatch(warning.textContent ?? "", /may create duplicates/u);
  const rows = warning.querySelectorAll('[aria-label="Already submitted"] .ds-run-row');
  assert.deepEqual(Array.from(rows, row => row.textContent), [`${typed.steps[0].label}UCPath`]);
}

describe("a one-click rerun", () => {
  it("queues a finished run once, undrawn, and Enter meanwhile asks for nothing", async () => {
    const ready = Promise.withResolvers<typeof h.READY>();
    const { dialog, plans, commands, drawnAtCommand } = await openOneClick({ readPreflight: () => ready.promise });
    await settleAll();
    assert.equal(drawn(), false);
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await dialog.rerender({ catalog: buildWorkflowCatalog([typed], servedFixtureSources([typed])) });
    assert.deepEqual([plans.length, commands.length], [0, 0], "nothing starts before the checks are read");
    await act(async () => { ready.resolve(h.READY); await Promise.resolve(); });
    await settleLong();
    assert.deepEqual([plans.length, commands.length, drawnAtCommand], [1, 1, [false]], "a catalog refresh while it waits neither stops nor repeats it");
  });

  const other: RunStartWorkflow = { ...typed, workflowId: "separations", label: "Separations" };
  const REFRESHES = { "a catalog refresh": () => ({ catalog: buildWorkflowCatalog([typed], servedFixtureSources([typed])) }),
    "another active workflow": () => ({ panelWorkflowId: "separations", catalog: buildWorkflowCatalog([typed, other], servedFixtureSources([typed, other])) }) } as const;
  it.each((["loading", "checking", "planning", "submitting"] as const).flatMap(phase => Object.entries(REFRESHES).map(([name, refresh]) => ({ phase, name, refresh }))))(
    "keeps its request through $name while $phase, starts once and reports the start", async ({ phase, refresh }) => {
      const held = Promise.withResolvers<undefined>(), calls = { loading: 0, checking: 0, planning: 0, submitting: 0 };
      const asked = async (at: typeof phase) => { calls[at] += 1; if (at === phase) await held.promise; };
      const { dialog, applied } = await openOneClick({
        rerunValues: async () => { await asked("loading"); return { state: "available", snapshot: finished }; },
        previewRerunWarnings: async request => { await asked("checking"); return RerunWarningWireSchema.parse({ workflowId: typed.workflowId,
          rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }); },
        submitStartPlan: async request => { await asked("planning"); return planFor(request); },
        executeCommand: async () => { await asked("submitting"); return h.APPLIED; },
      });
      await settleLong();
      assert.equal(calls[phase], 1, "the phase under test is out");
      await dialog.rerender(refresh());
      await settleLong();
      assert.equal(drawn(), false, "the refresh did not open the dialog");
      await act(async () => { held.resolve(undefined); await Promise.resolve(); });
      await settleLong();
      assert.deepEqual(calls, { loading: 1, checking: 1, planning: 1, submitting: 1 });
      assert.deepEqual([applied, h.closed], [[typed.workflowId], [false]]);
      assert.equal(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), null, "no readback is left behind");
    });

  it("reads its source again when the workflow it was restored for changed", async () => {
    let reads = 0;
    const { dialog } = await openOneClick({ rerunValues: async () => { reads += 1; return { state: "available", snapshot }; } });
    await settleLong();
    const changed = { ...typed, version: typed.version + 1 };
    await dialog.rerender({ catalog: buildWorkflowCatalog([changed], servedFixtureSources([changed])) });
    assert.deepEqual([reads, dialog.stage()], [2, "Steps"]);
  });

  it("presses Start by itself: the original input, once, then closes", async () => {
    const { plans, commands, drawnAtCommand } = await openOneClick({});
    await settleLong();
    assert.deepEqual([plans.length, commands.length, drawnAtCommand], [1, 1, [false]]);
    assert.deepEqual(plans[0].submissions, [{ mode: "search", emplId: "10873698", crmCheck: true, keepNonHdh: false, includeCrmDates: true }]);
    assert.equal(plans[0].dryRun, false);
    assert.deepEqual(h.closed, [false]);
  });

  it("opens Start with the repeat warning and queues only on the operator's press", async () => {
    const { dialog, plans, commands } = await openOneClick({}, { warns: true });
    await settleLong();
    assert.equal(dialog.stage(), "Start");
    const warning = document.querySelector('[aria-label="Repeat transaction warning"]');
    assert.ok(warning);
    assert.match(warning.textContent ?? "", /These transactions were already submitted/u);
    assert.match(warning.textContent ?? "", /Running them again may create duplicates\./u);
    assert.deepEqual([plans.length, commands.length], [0, 0]);
    await dialog.press("Start live run again");
    await settleLong();
    assert.deepEqual([plans.map(plan => plan.warningAcknowledgment), commands.length], [[h.HASH], 1]);
    assert.deepEqual(h.closed, [false]);
  });

  it("opens Start when a check fails", async () => {
    const { dialog, plans } = await openOneClick({ readPreflight: async () => h.readiness([{ check: "secrets.ucpath-sso", status: "fail" }]) });
    await settleLong();
    assert.equal(dialog.stage(), "Start");
    assert.equal(dialog.disabled("Start live run"), true);
    assert.deepEqual(plans, []);
  });

  it("opens Start when the plan is refused", async () => {
    const { dialog, commands } = await openOneClick({ submitStartPlan: async request => StartPlanWireSchema.parse({ ...planFor(request), planned: [], refused: [{ entry: 1, code: "active-run-exists", message: "running" }] }) });
    await settleLong();
    assert.equal(dialog.stage(), "Start");
    assert.match(dialog.text(), /already has a run in progress/u);
    assert.deepEqual(commands, []);
  });

  it.each([["reloaded", { rerunInOneClick: false }], ["failed", { source: snapshot }]] as const)("opens the Steps page and queues nothing for a %s rerun", async (_name, extra) => {
    const { dialog, plans } = await openOneClick({}, extra);
    await settleLong();
    assert.equal(dialog.stage(), "Steps");
    assert.deepEqual(plans, []);
  });
});

describe("what a rerun keeps of its source", () => {
  const dry = RerunValuesSnapshotSchema.parse({ ...finished, source: { ...finished.source, dryRun: true } });
  it("reviews the earlier receipt before starting a selected dry Rerun of a live source", async () => {
    const workflow: RunStartWorkflow = { ...typed, launchModes: { state: "preview-only", supportsDryRun: true,
      reason: "Live mode is unavailable.", stopPoint: "Dry run stops before Save." } };
    const { dialog, plans, commands } = await openOneClick({}, { workflow, warns: true, rerunInOneClick: false });
    await settleAll();
    await dialog.press("Next");
    await settleAll();
    const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')]
      .find(node => node.closest("label")?.textContent?.includes("Dry run"));
    assert.ok(toggle);
    assert.equal(toggle.checked, false);
    assert.equal(dialog.disabled("Start dry run"), true);
    await act(async () => toggle.click());
    await dialog.press("Start dry run");
    await settleLong();
    assertDryRepeatWarning();
    assert.equal(dialog.text().match(/Dry run stops before Save\./gu)?.length, 1);
    assert.deepEqual([plans.length, commands.length], [0, 0]);
    await dialog.press("Start dry run again");
    await settleLong();
    assert.deepEqual(plans.map(plan => [plan.dryRun, plan.warningAcknowledgment, plan.rerunSource?.runId]), [[true, h.HASH, finished.source.runId]]);
    assert.equal(commands.length, 1);
  });

  it("stays a dry run, with no switch to change it", async () => {
    const { plans } = await openOneClick({}, { source: dry });
    await settleLong();
    assert.deepEqual(plans.map(plan => plan.dryRun), [true]);
  });

  it("never runs live when the workflow has no dry run any more", async () => {
    assert.ok(descriptor?.surfaces.inputRun);
    const { dialog, plans } = await openOneClick({}, { source: dry, workflow: { ...typed, launchModes: { state: "live", supportsDryRun: false },
      inputRun: { state: "present", surface: { ...descriptor.surfaces.inputRun, supportsDryRun: false } } } });
    await settleLong();
    assert.match(dialog.text(), /No dry run here; use Start run\./u);
    assert.equal(dialog.disabled("Start run"), true);
    assert.deepEqual(plans, []);
  });

  it("offers no Dry run switch", async () => {
    const { dialog } = await openOneClick({}, { source: dry, rerunInOneClick: false });
    await settleAll();
    await dialog.press("Next");
    assert.doesNotMatch(dialog.text(), /Dry run/u);
    assert.equal(dialog.disabled("Start dry run"), false);
  });

  it.each([{ input: "retained", replacement: undefined }, { input: "replaced", replacement: "10000001" }])(
    "locks a dry source in conditional live Rerun with $input input through warning and submission", async ({ replacement }) => {
      assert.ok(typed.inputRun.state === "present");
      const inputRun: RunStartWorkflow["inputRun"] = replacement === undefined ? typed.inputRun : {
        state: "present", surface: { placeholder: typed.inputRun.surface.placeholder, supportsDryRun: true,
          parser: { split: { kind: "whole-text" }, rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
            constants: [
              { field: "mode", value: { kind: "text", text: "search" } },
              { field: "crmCheck", value: { kind: "boolean", value: true } },
              { field: "keepNonHdh", value: { kind: "boolean", value: false } },
              { field: "includeCrmDates", value: { kind: "boolean", value: true } },
            ] },
        },
      };
      const workflow: RunStartWorkflow = { ...typed, inputRun, launchModes: { state: "preview-only", supportsDryRun: true,
        liveInputMode: "search", reason: "Live mode requires Search.", stopPoint: "Dry run stops before Save." } };
      const source = replacement === undefined ? dry : RerunValuesSnapshotSchema.parse({ ...dry, source: { ...dry.source, outcome: "failed" } });
      const { dialog, plans, commands } = await openOneClick({}, { source, workflow, warns: true });
      await settleLong();
      if (replacement !== undefined) {
        await dialog.rerender({ rerun: { source: RUN_DIALOG_RERUN_SOURCE, inputText: replacement } });
        await settleLong();
      }
      if (dialog.stage() === "Steps") await dialog.press("Next");
      await settleAll();
      const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')]
        .find(node => node.closest("label")?.textContent?.includes("Dry run"));
      assert.ok(toggle?.checked);
      assert.equal(toggle.disabled, true);
      await act(async () => toggle.click());
      assert.equal(toggle.checked, true);
      assert.equal(h.buttons().some(button => h.buttonName(button) === "Start live run"), false);
      await dialog.press("Start dry run");
      await settleLong();
      assertDryRepeatWarning();
      assert.deepEqual([plans.length, commands.length], [0, 0]);
      await dialog.press("Start dry run again");
      await settleLong();
      assert.deepEqual(plans.map(plan => [plan.dryRun, plan.warningAcknowledgment, plan.rerunSource?.runId]), [[true, h.HASH, dry.source.runId]]);
      assert.deepEqual(plans[0]?.submissions, [{ mode: "search", emplId: replacement ?? h.TYPED,
        crmCheck: true, keepNonHdh: false, includeCrmDates: true }]);
      assert.equal(commands.length, 1);
    });

  it("keeps the source mode when prefilling a dry or interrupted Rerun request", () => {
    const options = { selectedValueIndexes: [], selectedStepKeys: [], dryRun: false,
      browserMode: "headless", captureBrowserScreenshots: true } as const;
    assert.equal(prefillRerun(dry, options).dryRun, true);
    const interrupted = RerunValuesSnapshotSchema.parse({ ...finished,
      source: { ...finished.source, outcome: "interrupted" }, retainedSteps: [] });
    assert.equal(prefillRerun(interrupted, { ...options, dryRun: true }).dryRun, false);
    assert.equal(prefillRerun(finished, { ...options, dryRun: true }).dryRun, true);
  });

  const pdf = servedIn(RUN_DIALOG_PDF_CATALOG);
  const artifact = { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: 12, sha256: "b".repeat(64) };
  const pdfSource = (value: unknown) => RerunValuesSnapshotSchema.parse({ ...finished, sourceInput: { state: "available", value },
    source: { ...finished.source, workflow: pdf.workflowId, descriptorVersion: pdf.version }, steps: [] });
  it("sends the original PDF and its choices again under a new reading", async () => {
    const value = { document: artifact, fileName: "one.pdf", readingId: "00000000-0000-4000-8000-0000000000ff", extractWithOcr: false, form: "w4" };
    const { plans } = await openOneClick({}, { workflow: pdf, source: pdfSource(value) });
    await settleLong();
    const { readingId, ...sent } = plans[0].submissions[0] as Record<string, unknown>;
    assert.deepEqual(sent, { document: artifact, fileName: "one.pdf", extractWithOcr: false, form: "w4" });
    assert.notEqual(readingId, value.readingId);
  });

  it("shows a manually read PDF as read manually, with no OCR switch to turn off", async () => {
    const value = { document: artifact, fileName: "one.pdf", readingId: "00000000-0000-4000-8000-0000000000ff", form: "w4", reading: { kind: "manual", actorId: h.ACTOR_ID, assertions: [] } };
    const { dialog } = await openOneClick({}, { workflow: pdf, source: pdfSource(value), rerunInOneClick: false });
    await settleAll();
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    assert.match(dialog.text(), /Manual reading/u);
    assert.doesNotMatch(dialog.text(), /Read with OCR|OCR o(n|ff)/u);
  });

  it("sends the operator to Start run when the original PDF is gone", async () => {
    const { dialog, plans } = await openOneClick({}, { workflow: pdf, source: pdfSource({ fileName: "one.pdf" }) });
    await settleLong();
    assert.match(dialog.text(), /The original input can't be reused; use Start run\./u);
    assert.deepEqual(plans, []);
  });

  it("opens an interrupted PDF rerun and requests the retained source without restoring its input", async () => {
    const workflow: RunStartWorkflow = { ...pdf, rows: undefined, steps: [
      { ...pdf.steps[0], key: "read", label: "Read", control: { state: "omittable",
        form: { fields: [{ key: "value", label: "Value", kind: "text" }] }, forces: ["finish"] } },
      { ...pdf.steps[0], key: "finish", label: "Finish", control: { state: "omittable", form: { fields: [] }, forces: [] } },
    ] };
    const source = RerunValuesSnapshotSchema.parse({ ...pdfSource({ fileName: "one.pdf" }),
      source: { ...finished.source, workflow: pdf.workflowId, descriptorVersion: pdf.version, outcome: "interrupted" },
      sourceInput: { state: "unavailable", reason: "incompatible" }, retainedSteps: [{ key: "read", repeatable: true }] });
    const { dialog, plans } = await openOneClick({}, { workflow, source });
    await settleLong();
    assert.equal(dialog.stage(), "Steps");
    assert.equal(plans.length, 0);
    assert.equal(dialog.disabled("Next"), false);
    await dialog.press("Next");
    await settleAll();
    assert.equal(dialog.disabled("Start live run"), false);
    await dialog.press("Start live run");
    await settleAll();
    assert.equal(plans.length, 1);
    assert.deepEqual(plans[0]?.submissions, []);
    assert.equal(plans[0]?.workbookReferences, undefined);
    assert.equal(plans[0]?.rerunSource?.runId, source.source.runId);
    assert.deepEqual(plans[0]?.selectedStepKeys, ["finish"]);
  });

  it("sends the operator to Start run when the original spreadsheet is gone", async () => {
    const workflow = servedIn(RUN_DIALOG_REFERENCE_CATALOG);
    const value = RerunValuesSnapshotSchema.parse({ ...(runDialogRerunSnapshot() as { snapshot: typeof snapshot }).snapshot,
      spreadsheets: [{ typeId: workflow.workbookReference?.id, libraryId: "gone", sheetId: "s1" }] });
    const { dialog, plans } = await openOneClick(RUN_DIALOG_REFERENCE_READS, { workflow, source: value, rerunInOneClick: false });
    await settleLong();
    assert.match(dialog.text(), /The original input can't be reused; use Start run\./u);
    assert.equal(dialog.disabled("Next"), true);
    assert.deepEqual(plans, []);
  });
});
