// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { useRunLaunch } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { RunLaunchHost } from "../../../../src/dashboard/surfaces/run-start/run-launch.js";
import { SettingsPage } from "../../../../src/dashboard/surfaces/settings/settings.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { settingsStoryServer } from "../../../support/fixtures/dashboard/settings-story-fixtures.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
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
  const previews: ReturnType<typeof RerunWarningRequestSchema.parse>[] = [];
  const dialog = await h.openDialog(h.stubClient({
    submitStartPlan: async request => { plans.push(StartPlanRequestSchema.parse(request)); return planFor(request); },
    executeCommand: async command => { commands.push(command); drawnAtCommand.push(drawn()); return h.APPLIED; },
    rerunValues: async () => ({ state: "available", snapshot: source }),
    previewRerunWarnings: async request => {
      const preview = RerunWarningRequestSchema.parse(request);
      previews.push(preview);
      return RerunWarningWireSchema.parse({ workflowId: workflow.workflowId, rerun: { source: preview.source, warningDigest: h.HASH,
        warnings: warns ? [{ nodeId: workflow.steps[0].key, taskId: "ucpath/save-row", system: "ucpath", businessKeyDigest: h.HASH,
          writeIntentId: "d1000000-0000-4000-8000-000000000001", evidenceDigest: h.HASH }] : [] } });
    },
    ...served,
  }), { workflows: [workflow], panelWorkflowId: workflow.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick }, workflowId => applied.push(workflowId));
  return { dialog, plans, commands, drawnAtCommand, applied, previews };
}

it("starts Rerun directly under its stage tabs and keeps the Options group named", async () => {
  const { dialog } = await openOneClick({}, { rerunInOneClick: false });
  const next = () => document.querySelector('[aria-label="Run configuration path"]')?.nextElementSibling;
  assert.equal(next()?.getAttribute("data-slot"), "dialog-body");
  await dialog.press("Next");
  assert.equal(next()?.getAttribute("data-slot"), "dialog-body");
  assert.ok(document.querySelector('[role="region"][aria-label="Options"]'));
});

it.each([true, false])("returns from missing Duo to explicit rerun review with one-click eligibility %s", async rerunInOneClick => {
  const pending = Promise.withResolvers<typeof h.READY>();
  const refreshed = Promise.withResolvers<typeof h.READY>();
  let read = pending;
  const { dialog, plans, commands, previews } = await openOneClick({ readPreflight: () => read.promise }, { rerunInOneClick });
  const fixes: unknown[] = [];
  const props = { settingsFix: { duoNotSetUp: true, open: (section: string, target?: string) => fixes.push([section, target]) } };
  await dialog.rerender(props);
  if (!rerunInOneClick) await dialog.press("Next");
  await act(async () => pending.resolve(h.readiness([{ check: "browser.duo-key", status: "fail" }])));
  await settleAll();
  assert.deepEqual(fixes, [["account", "security.duo"]]);
  assert.equal(previews.length, 0);
  await dialog.rerender({ ...props, hidden: true });
  read = refreshed;
  await dialog.rerender({ settingsFix: { ...props.settingsFix, duoNotSetUp: false } });
  assert.equal(dialog.stage(), "Start");
  assert.equal(await dialog.enter({ on: document.body }), false);
  await act(async () => refreshed.resolve(h.READY));
  await settleAll();
  assert.deepEqual([plans.length, commands.length, h.closed.length], [0, 0, 0]);
  assert.equal(previews.length, 0);
  assert.equal(dialog.disabled("Start live run"), false);
  await dialog.press("Start live run");
  await settleLong();
  assert.deepEqual([plans.length, commands.length], [1, 1]);
  assert.deepEqual(previews, [{ workflowId: typed.workflowId, source: {
    runId: finished.source.runId, expectedVersion: finished.source.version, intent: "rerun",
    selectedStepKeys: plans[0].rerunSource?.selectedStepKeys,
  } }]);
});

function AccountRoundTrip({ launcher, account }: { launcher: DashboardClient; account: DashboardClient }) {
  const [destination, setDestination] = useState<{ section: string; target?: string }>();
  const controller = useRunLaunch(false, "main", undefined, destination !== undefined);
  const launch = createElement(RunLaunchHost, {
    controller, catalog: buildWorkflowCatalog([typed], servedFixtureSources([typed])), panelWorkflowId: typed.workflowId,
    actorId: h.ACTOR_ID, hidden: destination !== undefined,
    settingsFix: { open: (section, target) => setDestination({ section, target }) },
  });
  const settings = destination === undefined ? null : createElement(DashboardClientProvider, { client: account,
    children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID, children: createElement(SettingsPage, {
      navigation: { section: destination.section, searchTarget: destination.target, backToRun: true,
        onClose: () => setDestination(undefined), onSection: (section, target) => setDestination({ section, target }) },
      profile: { actorId: h.ACTOR_ID, profileName: "Synthetic Operator", descriptorFingerprint: h.HASH,
        accountPage: { values: {}, details: async () => { throw new Error("unexpected profile edit"); } } },
    }) }) });
  return createElement(ToastProvider, null, createElement(DashboardClientProvider, { client: launcher,
    children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID, children: createElement("main", { id: "main" },
      createElement("button", { onClick: () => controller.openRerun(RUN_DIALOG_RERUN_SOURCE, undefined, true) }, "Rerun source"),
      launch, settings,
    ) }) }));
}

function mountedButton(name: string) {
  const button = h.buttons().find(entry => h.buttonName(entry) === name);
  assert.ok(button, name);
  return button;
}

async function clickMounted(name: string) {
  const button = mountedButton(name);
  assert.equal(button.disabled, false, name);
  await act(async () => button.click());
}

function accountReturn(original: typeof snapshot) {
  const story = settingsStoryServer({ credentials: "username-only" });
  const refreshed = Promise.withResolvers<typeof h.READY>();
  const failed = h.readiness([{ check: "secrets.ucpath-sso", status: "fail" }]);
  const readPreflight = vi.fn<() => Promise<typeof h.READY>>().mockResolvedValueOnce(failed).mockImplementation(() => refreshed.promise);
  const plan = vi.fn(async (request: StartPlanRequest) => planFor(request));
  const execute = vi.fn(async () => h.APPLIED);
  const rerunValues = vi.fn<DashboardClient["rerunValues"]>(async () => ({ state: "available", snapshot: original }));
  const launcher = h.stubClient({
    readPreflight, launchSettings: options => story.client.launchSettings(options), rerunValues,
    previewRerunWarnings: async request => {
      const { source } = RerunWarningRequestSchema.parse(request);
      return RerunWarningWireSchema.parse({ workflowId: typed.workflowId, rerun: { source, warnings: [], warningDigest: h.HASH } });
    },
    submitStartPlan: plan, executeCommand: execute,
  });
  return { story, launcher, refreshed, readPreflight, rerunValues, plan, execute };
}

async function reviewAfterAccount({ story, launcher, readPreflight, plan, execute }: ReturnType<typeof accountReturn>, review: () => Promise<void>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(createElement(AccountRoundTrip, { launcher, account: story.client })));
    await clickMounted("Rerun source");
    await settleLong();
    assert.ok(document.querySelector(".settings-account-page"));
    assert.equal(readPreflight.mock.calls.length, 1);
    assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [0, 0]);
    await clickMounted("Edit UCSD password");
    const input = document.querySelector<HTMLInputElement>('input[name="ucpathPassword"]');
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic-round-trip-password");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickMounted("Save");
    await vi.waitFor(async () => {
      const status = await story.client.launchSettings();
      assert.equal(status.protectedSettings.state, "available");
      assert.equal(status.protectedSettings.entries.find(entry => entry.name === "ucpathPassword")?.present, true);
    });
    await settleLong();
    await clickMounted("Back to app, Close settings");
    assert.equal(readPreflight.mock.calls.length, 2);
    assert.equal(mountedButton("Start live run").disabled, true);
    await review();
  } finally {
    await act(async () => root.unmount());
  }
}

it("returns from mounted SSO Account to the same Rerun and waits for a fresh explicit Start", async () => {
  const trip = accountReturn(finished);
  const { refreshed, plan, execute } = trip;
  await reviewAfterAccount(trip, async () => {
    await act(async () => refreshed.resolve(h.READY));
    await settleLong();
    assert.equal(mountedButton("Start live run").disabled, false);
    assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [0, 0]);
    await clickMounted("Start live run");
    await settleLong();
    assert.deepEqual([plan.mock.calls.length, execute.mock.calls.length], [1, 1]);
    const [request] = plan.mock.calls[0];
    const { runId, expectedVersion } = RUN_DIALOG_RERUN_SOURCE;
    assert.deepEqual(request.rerunSource, { runId, expectedVersion, intent: "rerun", copiedFrom: [], selectedStepKeys: typed.steps.map(step => step.key) });
  });
});

it("keeps the same Rerun and its selected steps in review when readiness still fails after the Account save", async () => {
  const trip = accountReturn(RerunValuesSnapshotSchema.parse({ ...finished, sourceInput: { state: "available",
    value: { mode: "search", emplId: "10873698", crmCheck: false, keepNonHdh: false, includeCrmDates: false } } }));
  const { refreshed, readPreflight, rerunValues, plan, execute } = trip;
  await reviewAfterAccount(trip, async () => {
    await act(async () => refreshed.resolve(h.readiness([{ check: "secrets.ucpath-sso", status: "fail" }])));
    await settleLong();
    assert.equal(mountedButton("Check again: UCSD sign-in").disabled, false);
    assert.ok(document.querySelector(".settings-account-page") === null);
    await clickMounted("1 Steps");
    const included = [...document.querySelectorAll<HTMLInputElement>('.launch-dialog [role="switch"]')].filter(step => step.checked);
    assert.deepEqual(included.map(step => step.closest("label")?.textContent), ["Include Search for person", "Include Read employment status"]);
    await clickMounted("Next");
    assert.equal(mountedButton("Start live run").disabled, true);
    const { runId, expectedVersion } = RUN_DIALOG_RERUN_SOURCE;
    assert.deepEqual(rerunValues.mock.calls, [[{ runId, expectedVersion }]]);
    assert.deepEqual([readPreflight.mock.calls.length, plan.mock.calls.length, execute.mock.calls.length], [2, 0, 0]);
  });
});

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
      assert.equal(window.sessionStorage.length, 0, "nothing is left behind");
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
    assert.ok(document.querySelector('[aria-label="Repeat transaction warning"]'));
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
    assert.doesNotMatch(dialog.text(), /Status is from the earlier run/u);
    assert.equal(document.querySelector('[data-status="completed"]')?.textContent, "Done");
    assert.deepEqual(plans, []);
  });
});

describe("what a rerun keeps of its source", () => {
  const dry = RerunValuesSnapshotSchema.parse({ ...finished, source: { ...finished.source, dryRun: true } });
  it("stays a dry run, with no switch to change it", async () => {
    const { plans } = await openOneClick({}, { source: dry });
    await settleLong();
    assert.deepEqual(plans.map(plan => plan.dryRun), [true]);
  });

  it("never runs live when the workflow has no dry run any more", async () => {
    assert.ok(descriptor?.surfaces.inputRun);
    const { dialog, plans } = await openOneClick({}, { source: dry, workflow: { ...typed, inputRun: { state: "present", surface: { ...descriptor.surfaces.inputRun, supportsDryRun: false } } } });
    await settleLong();
    assert.match(dialog.text(), /Dry run is unavailable, use Start run for a live run/u);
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
    assert.match(dialog.text(), /The original input cannot be reused; use Start run\./u);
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
    assert.match(dialog.text(), /The original input cannot be reused; use Start run\./u);
    assert.equal(dialog.disabled("Next"), true);
    assert.deepEqual(plans, []);
  });
});
