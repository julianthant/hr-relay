// @vitest-environment jsdom
import { SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { launchModes } from "../../../../src/backend/runs/start/launch-modes.js";
import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { RerunValuesRequestSchema, RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { RunStartDialog, type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { startCommandFingerprint, StartCommandResultWireSchema } from "../../../../src/models/dashboard/start-command-result.js";
import { ItemAttemptHistoryResponseSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { readLaunchRecovery, readLaunchVerificationPlan } from "../../../../src/dashboard/surfaces/run-start/run-launch-recovery.js";
import type { CommandResult } from "../../../../src/rules/commands/commands.js";

import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-queue.js";

const h = createRunStartDialogHarness();
let routedRoot: Root | undefined;
let reopenRoot: Root | undefined;
afterEach(async () => {
  await act(async () => { routedRoot?.unmount(); reopenRoot?.unmount(); });
  routedRoot = undefined; reopenRoot = undefined;
  await h.cleanup();
});
const descriptor = DESCRIPTORS.find(flow => flow.id === "onboarding"); assert.ok(descriptor?.surfaces.inputRun);
const descriptorId = descriptor.id;
const rerunDescriptor = descriptor;
const workflow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  launchModes: launchModes(descriptor), requiredWorkbookFields: [...descriptor.requiredWorkbookFields], workbookReference: descriptor.workbookReference,
  steps: projectStartSteps(descriptor), inputRun: { state: "present", surface: descriptor.surfaces.inputRun } };
const entry = WorkbookLibraryEntrySchema.parse({ libraryId: "roster", name: "Roster", version: 1, updatedAt: "2026-11-01T00:00:00Z", rowCount: 2,
  worksheets: [{ id: "first", name: "First" }, { id: "second", name: "Second" }], metadata: { typeId: "onboarding-roster", sharePoint: null },
  type: { id: "onboarding-roster", name: "Roster", keyFieldId: "email", fields: ["email"], defaultWorkbookId: "roster" },
  state: { libraryId: "roster", revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
const currentWorkbook = SavedWorkbookSchema.parse({ libraryId: entry.libraryId, version: entry.version,
  createdAt: entry.updatedAt, savedAt: entry.updatedAt, workbook: {
  name: "Roster", libraryId: entry.libraryId, themes: [], hasFormulas: false,
  sheets: entry.worksheets.map(sheet => ({ ...sheet, width: descriptor.requiredWorkbookFields.length, hidden: [],
    columnBindings: descriptor.requiredWorkbookFields.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" })),
    rows: [{ id: "header", cells: descriptor.requiredWorkbookFields.map(value => ({ value })) },
      ...["same-row", "next-row"].map(id => ({ id, cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === 'email' ? 'duplicate@example.test' : '' })) }))],
  })),
} });
const compatibility = projectWorkbookCompatibility([descriptor], [{ libraryId: entry.libraryId, version: entry.version, origin: { kind: 'local' }, removed: false,
  sheets: currentWorkbook.workbook.sheets.map(sheet => ({ id: sheet.id, name: sheet.name,
    mappings: (sheet.columnBindings ?? []).map((binding, column) => ({ fieldId: binding.fieldId!, column, basis: 'manual' as const })) })) }]);
const libraryReads = { workbookList: async () => [], workbookCatalog: async () => [entry], workbookCompatibility: async () => compatibility,
  workbookTypes: async () => [entry.type], workbookOpen: async () => currentWorkbook };
const savedRows = () => [...document.querySelectorAll<HTMLTableRowElement>('table[aria-label="Saved spreadsheet rows"] tbody tr')];
async function mode(value: string) { const radio = document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`); assert.ok(radio); await act(async () => radio.click()); }
async function chooseCurrent() { await h.chooseReference('Roster', 'First'); }
function proposal(request: StartPlanRequest, partial = false) {
  return StartPlanWireSchema.parse({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), workflowId: descriptorId, priority: request.priority, dryRun: request.dryRun,
    ...(request.rerunSource ? { rerun: { source: request.rerunSource, warnings: [], warningDigest: h.HASH, acknowledgment: request.warningAcknowledgment } } : {}),
    planned: request.submissions.flatMap((_, index) => partial && index === 1 ? [] : [{ logicalKey: `entry-${index}`, title: `Row ${index + 1}`, matchKey: `row-${index}`,
      workbookReferences: (request.workbookReferences ?? []).filter(reference => reference.entry === index + 1).map(reference => ({ libraryId: reference.libraryId, version: reference.expectedVersion, worksheets: entry.worksheets.filter(sheet => sheet.id === reference.sheetId).map(sheet => ({ sheetId: sheet.id, name: sheet.name })), type: entry.type,
        ...(reference.selectedRow ? { selectedRow: reference.selectedRow } : {}) })),
    }]), refused: partial ? [{ entry: 2, code: "active-run-exists", message: "Duplicate email refused" }] : [],
  });
}

async function selectPreview() {
  const start = h.buttons().find(button => h.buttonName(button) === "Start dry run");
  assert.ok(start);
  assert.equal(start.disabled || start.getAttribute("data-disabled") !== null, true);
  const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
  assert.ok(toggle);
  assert.equal(toggle.checked, false);
  await act(async () => toggle.click());
}

it.each(["late catalog", "sidebar workflow", "restored route"])("shows and previews the same default Onboarding steps after %s opens the mounted launcher", async path => {
  let planned: StartPlanRequest | undefined;
  const client = h.stubClient({ ...libraryReads, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input);
    return proposal(planned);
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  routedRoot = root;
  let openOnboarding = () => {};
  function Harness() {
    const [loaded, setLoaded] = useState(path !== "late catalog");
    const [route, setRoute] = useState<AppRouteState>(path === "restored route"
      ? { start: true, view: { launchServed: descriptorId, launchCustomize: false } } : { start: false });
    openOnboarding = () => {
      setLoaded(true);
      setRoute({ start: true, view: { launchServed: descriptorId, launchStage: "Input", launchCustomize: false } });
    };
    const workflows = loaded ? [h.WORKFLOWS[0], workflow] : [];
    return createElement(ViewNavigationProvider, { route, setRoute,
      children: createElement(DashboardClientProvider, { client,
        children: createElement(ToastProvider, { children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID,
          children: createElement(RunStartDialog, { open: route.start === true, onOpenChange() {},
            catalog: buildWorkflowCatalog(workflows, servedFixtureSources(workflows)),
            panelWorkflowId: h.WORKFLOWS[0].workflowId, actorId: h.ACTOR_ID }) }) }) }) });
  }
  await act(async () => root.render(createElement(Harness)));
  if (path !== "restored route") await act(async () => openOnboarding());
  await h.settle(); await chooseCurrent();
  assert.equal(document.querySelector<HTMLInputElement>('input[value="new-hire"]')?.checked, true, `New hire is selected on the ${path} without a click`);
  await mode("new-hire");
  const press = async (name: string) => {
    const button = h.buttons().find(button => h.buttonName(button) === name); assert.ok(button, name);
    await act(async () => button.click());
  };
  await press("Next"); for (let wait = 0; wait < 6; wait += 1) await h.settle();
  await selectPreview();
  assert.deepEqual([planned], [undefined]);
  await press("Start dry run");
  assert.ok(planned, document.body.textContent ?? "Planner was not called");
  assert.equal(planned.dryRun, true);
  assert.deepEqual(planned.selectedStepKeys, workflow.steps.filter(step => step.includedByDefault).map(step => step.key));
  assert.equal(planned.selectedStepKeys.length, 8, "Onboarding defaults include all eight steps, with the reference check");
});

it("reads catalog and compatibility without the workbook list while the launcher moves between stages", async () => {
  const reads = { workbookList: 0, workbookCatalog: 0, workbookCompatibility: 0 };
  const counted = { ...libraryReads,
    workbookList: async () => { reads.workbookList += 1; return []; },
    workbookCatalog: async () => { reads.workbookCatalog += 1; return libraryReads.workbookCatalog(); },
    workbookCompatibility: async () => { reads.workbookCompatibility += 1; return libraryReads.workbookCompatibility(); } };
  const dialog = await h.openDialog(h.stubClient({ ...counted }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle(); await chooseCurrent(); await mode("rehire");
  await dialog.press("Next"); await h.settle();
  assert.equal(reads.workbookList, 0, "Start run never lists whole workbooks");
  assert.deepEqual([reads.workbookCatalog, reads.workbookCompatibility], [1, 1], "the opening loads the reference catalog once");
});

it("uses saved rows only, requires a common explicit mode and preserves duplicate physical entry/refusal correspondence", async () => {
  let planned: StartPlanRequest | undefined;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, submitStartPlan: async input => { planned = StartPlanRequestSchema.parse(input); return proposal(planned, true); } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle(); await chooseCurrent();
  assert.equal(document.querySelector("textarea") === null, true);
  assert.equal(document.querySelectorAll('input[type="radio"]:checked').length, 1, "the first mode is preselected");
  assert.equal(savedRows().length, 2); assert.equal(document.querySelector('table[aria-label="Saved spreadsheet rows"] [role="checkbox"]') === null, true, "rows are not individually selectable");
  assert.match(dialog.text(), /2 people from First/u); assert.equal(dialog.disabled("Next"), false, "the preselected first mode applies to every row");
  await mode("rehire"); await dialog.press("Next");
  assert.equal(dialog.text().includes("Reference spreadsheet"), false, "row-source reference controls are only in Input");
  await dialog.press("Start live run"); assert.ok(planned);
  assert.deepEqual(planned.submissions, [{ email: "duplicate@example.test", mode: "rehire" }, { email: "duplicate@example.test", mode: "rehire" }]);
  assert.deepEqual(planned.workbookReferences?.map(reference => [reference.entry, reference.libraryId, reference.expectedVersion, reference.selectedRow]), [
    [1, "roster", 1, { sheetId: "first", rowId: "same-row" }], [2, "roster", 1, { sheetId: "first", rowId: "next-row" }],
  ]);
  assert.match(dialog.text(), /First · Row 3: duplicate@example\.test already has a run in progress\./u);
  assert.doesNotMatch(dialog.text(), /Duplicate email refused/u, "the refusal notice is one plain sentence, never the server text");
});

it("retains the original issued envelope after an unknown result and later mode edits", async () => {
  const commands: unknown[] = [];
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, submitStartPlan: async input => proposal(StartPlanRequestSchema.parse(input)),
    executeCommand: async input => { commands.push(input); throw new Error("Reply lost after dispatch"); },
  }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle();
  await chooseCurrent();
  await mode("new-hire");
  await dialog.press("Next");
  await selectPreview();
  assert.equal(commands.length, 0);
  await dialog.press("Start dry run");
  const retained = window.sessionStorage.getItem(window.sessionStorage.key(0) ?? ""); assert.ok(retained);
  await dialog.press("1 Input"); await mode("rehire");
  assert.equal(window.sessionStorage.getItem(window.sessionStorage.key(0) ?? ""), retained);
  assert.equal(commands.length, 1); assert.equal(dialog.disabled("Next"), true);
});

const receiptScenarios = ["recorded", "unavailable", "lost", "wrong fingerprint", "wrong mode", "wrong command", "wrong plan", "wrong run", "unmounted"] as const;
const differentReceiptId = "40000000-0000-4000-8000-000000000024";
const browserModeText = () => document.querySelector('[data-run-choice="Browser mode"]')?.textContent;

function rehireReceipt(original: Extract<CommandResult, { affectedTargets: unknown }>, fingerprint: string, scenario: typeof receiptScenarios[number]) {
  if (scenario === "unavailable") return StartCommandResultWireSchema.parse({ state: "unavailable" });
  const firstRun = original.affectedTargets.find(target => target.family === "run");
  return StartCommandResultWireSchema.parse({ state: "recorded", dryRun: scenario === "wrong mode",
    commandFingerprint: scenario === "wrong fingerprint" ? h.HASH : fingerprint,
    result: { ...original, commandId: scenario === "wrong command" ? differentReceiptId : original.commandId,
      affectedTargets: original.affectedTargets.map(target => {
        if (target.family === "start" && scenario === "wrong plan") return { ...target, startPlanId: differentReceiptId };
        if (target === firstRun && scenario === "wrong run") return { ...target, runId: differentReceiptId };
        return target;
      }) } });
}

it.each(receiptScenarios)(
  "checks the original live Rehire Start once per activation when proof is %s", async scenario => {
    const submitted = vi.fn(async () => h.APPLIED);
    const served = h.stubClient({ ...libraryReads, submitStartPlan: async input => proposal(StartPlanRequestSchema.parse(input)), executeCommand: submitted });
    const receipt = Promise.withResolvers<Response>();
    const lookup = vi.fn((_url: string, _init?: RequestInit) => receipt.promise);
    const resultClient = createDashboardClient({ baseUrl: window.location.origin, fetchImpl: lookup });
    const missingRun = vi.fn((runId: string) => ItemAttemptHistoryResponseSchema.parse({
      schemaVersion: 1, state: "unavailable", selected: { state: "absent", disposition: "absent", runId }, reason: "run-not-found",
    }));
    let original: Awaited<ReturnType<typeof served.executeCommand>> | undefined;
    let shown = true;
    const applied = vi.fn();
    const dialog = await h.openDialog({
      ...served,
      startCommandResult: (...args) => resultClient.startCommandResult(...args),
      itemAttemptHistory: (runId, options) => runId === differentReceiptId ? Promise.resolve(missingRun(runId)) : served.itemAttemptHistory(runId, options),
      executeCommand: async input => {
        original = await served.executeCommand(input);
        throw new Error("Start reply lost");
      },
    }, { workflows: [workflow], panelWorkflowId: descriptorId }, applied, child => shown ? child : createElement("div"));
    await h.settle();
    assert.deepEqual(h.closed, [], "initial mount does not request close");
    await chooseCurrent();
    assert.deepEqual(h.closed, [false], "the worksheet helper sends Escape before recovery begins");
    h.closed.length = 0;
    await mode("rehire");
    await dialog.press("Next");
    await dialog.chooseBrowserMode("headless");
    await dialog.press("Start live run");
    const retained = readLaunchRecovery(window.sessionStorage, h.ACTOR_ID);
    assert.ok(retained);
    assert.equal(submitted.mock.calls.length, 1);
    assert.deepEqual(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID)?.rehire, {});
    const saved = window.sessionStorage.getItem(`hrauto:run-launch:v1:${h.ACTOR_ID}`);
    assert.ok(saved);
    assert.doesNotMatch(saved, /duplicate@example\.test|Row [12]|logicalKey|matchKey|submissions|rawInput|sourceInput/u);
    assert.equal(lookup.mock.calls.length, 0);
    assert.deepEqual(h.closed, []);
    assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
    const check = h.buttons().find(button => h.buttonName(button) === "Check result");
    assert.ok(check);
    await act(async () => { check.click(); check.click(); });
    assert.equal(lookup.mock.calls.length, 1);
    assert.equal(dialog.disabled("Check result"), true);
    assert.equal(dialog.disabled("Start live run"), true);
    assert.equal(browserModeText(), "Hidden");
    assert.deepEqual([h.closed, applied.mock.calls], [[], []]);
    assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), retained);
    const [url, init] = lookup.mock.calls[0];
    const fingerprint = startCommandFingerprint(retained);
    assert.equal(String(url), `${window.location.origin}/api/v1/run-commands/${retained.commandId}/start-result?commandFingerprint=${fingerprint}&dryRun=false`);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.body, undefined);
    assert.ok(original && (original.state === "applied" || original.state === "already-applied"));
    const root = original.affectedTargets.find(target => target.family === "run");
    assert.ok(root);
    if (scenario === "unmounted") {
      shown = false;
      await dialog.rerender({});
      assert.equal(init?.signal?.aborted, true);
      shown = true;
      await dialog.rerender({});
      assert.equal(dialog.stage(), "Input");
      assert.equal(dialog.disabled("Next"), true);
      assert.equal(dialog.disabled("Check result"), false);
      assert.equal(dialog.disabled(workflow.label), true);
      assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
      await dialog.press("Next");
    }
    const reply = rehireReceipt(original, fingerprint, scenario);
    await act(async () => {
      if (scenario === "lost") receipt.reject(new Error("Check reply lost"));
      else receipt.resolve(Response.json(reply));
    });
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(submitted.mock.calls.length, 1);
    assert.equal(lookup.mock.calls.length, 1);
    assert.deepEqual(missingRun.mock.calls, scenario === "wrong run" ? [[differentReceiptId]] : []);
    if (scenario === "recorded") {
      assert.deepEqual(applied.mock.calls, [[descriptorId, 2, root.runId, FIXTURE_DAY_WIRE.day]]);
      assert.equal(h.closed.at(-1), false);
      assert.deepEqual(h.closed, [false]);
      assert.equal(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), null);
      assert.equal(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID), undefined);
      assert.equal(dialog.stage(), "Input");
      assert.equal(savedRows().length, 0);
      assert.equal(dialog.disabled(workflow.label), false);
    } else {
      assert.deepEqual(applied.mock.calls, []);
      assert.deepEqual(h.closed, []);
      assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), retained);
      assert.equal(window.sessionStorage.getItem(`hrauto:run-launch:v1:${h.ACTOR_ID}`), saved);
      if (scenario !== "unmounted") {
        assert.match(dialog.text(), /Rehire start could not be confirmed and stays locked/u);
        assert.equal(dialog.disabled("Start live run"), true);
        assert.equal(dialog.disabled("Check result"), false);
        assert.equal(dialog.disabled("1 Input"), true);
        assert.equal(browserModeText(), "Hidden");
        await dialog.press("Start live run");
        assert.equal(submitted.mock.calls.length, 1);
      } else {
        assert.equal(dialog.disabled("Next"), true);
        assert.equal(dialog.disabled(workflow.label), true);
        assert.equal(dialog.disabled("Check result"), false);
      }
    }
  });

it("runs every row of both selected sheets and pins each row to its own sheet", async () => {
  let planned: StartPlanRequest | undefined;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input); return proposal(planned);
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle(); await chooseCurrent();
  await h.chooseWorksheets(["First", "Second"]);
  assert.equal(savedRows().length, 4);
  await mode("rehire");
  await dialog.press("Next"); await dialog.press("Start live run");
  assert.deepEqual(planned?.workbookReferences?.map(({ sheetId, selectedRow }) => [sheetId, selectedRow]), [
    ["first", { sheetId: "first", rowId: "same-row" }], ["second", undefined], ["first", { sheetId: "first", rowId: "next-row" }], ["second", undefined],
    ["first", undefined], ["second", { sheetId: "second", rowId: "same-row" }], ["first", undefined], ["second", { sheetId: "second", rowId: "next-row" }]]);
});

function rerunSnapshot(several = false) {
  const source = RerunValuesRequestSchema.parse({ runId: "22222222-2222-4222-8222-222222222222", expectedVersion: 3 });
  const snapshot = RerunValuesSnapshotSchema.parse({ source: { runId: source.runId, version: source.expectedVersion, workflow: rerunDescriptor.id,
    descriptorVersion: rerunDescriptor.version, contractFingerprint: rerunDescriptor.contractFingerprint, outcome: "failed", dryRun: false, priority: "interactive", browserMode: "headless" }, sourceInput: { state: "available", value: { email: "source@example.test", mode: "rehire" } },
    spreadsheets: (several ? ["first", "second"] : ["first"]).map(sheetId => ({ typeId: workflow.workbookReference?.id, libraryId: entry.libraryId, sheetId })),
    steps: rerunDescriptor.timeline.map(step => ({ key: step.key, state: "unfinished", nodes: step.nodes.map(node => ({ nodeId: node.id, state: "unfinished", reason: "not-recorded" })) })), values: [], transactions: [] });
  return { source, snapshot };
}

it("reruns the original person and mode with both saved worksheets at the current revision", async () => {
  const { source, snapshot } = rerunSnapshot(true);
  let planned: StartPlanRequest | undefined;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, rerunValues: async () => ({ state: "available", snapshot }),
    previewRerunWarnings: async input => RerunWarningWireSchema.parse({ workflowId: descriptor.id, rerun: { source: RerunWarningRequestSchema.parse(input).source, warnings: [], warningDigest: h.HASH } }),
    submitStartPlan: async input => { planned = StartPlanRequestSchema.parse(input); return proposal(planned); },
  }), { workflows: [workflow], panelWorkflowId: descriptor.id, rerunSource: source });
  await h.settle();
  assert.equal(savedRows().length, 0); assert.equal(document.querySelector(".launch-dialog textarea") === null, true);
  assert.equal(h.buttons().some(button => ["Change spreadsheet", "Roster version", "Remove Roster"].includes(h.buttonName(button))), false);
  const picker = h.buttons().find(button => h.buttonName(button) === "Roster worksheets, 2 worksheets"); assert.ok(picker);
  await act(async () => picker.click());
  assert.deepEqual([...document.body.querySelectorAll('[role="menuitemcheckbox"]')].map(item =>
    [item.textContent, item.getAttribute("aria-checked"), item.getAttribute("aria-disabled")]), [["Second", "true", "true"], ["First", "true", "true"]]);
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await dialog.press("2 Start"); await dialog.press("Start live run"); assert.ok(planned);
  assert.deepEqual(planned.submissions, [{ email: "source@example.test", mode: "rehire" }]);
  assert.deepEqual(planned.workbookReferences, [
    { entry: 1, libraryId: entry.libraryId, sheetId: "first", expectedVersion: 1 },
    { entry: 1, libraryId: entry.libraryId, sheetId: "second", expectedVersion: 1 },
  ]);
});

it("preselects the historical worksheet and plans the revised content only on confirmation", async () => {
  const { source, snapshot } = rerunSnapshot();
  const moved = WorkbookLibraryEntrySchema.parse({ ...entry, version: 2 });
  const movedCompatibility = projectWorkbookCompatibility([descriptor], compatibility.libraries.map(({ libraryId, sheets }) => ({
    libraryId, version: moved.version, origin: { kind: "local" as const }, removed: false,
    sheets: sheets.map(sheet => ({ id: sheet.sheetId, name: sheet.sheetName, mappings: sheet.mappings })),
  })));
  const plans: StartPlanRequest[] = [];
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookCatalog: async () => [moved],
    workbookCompatibility: async () => movedCompatibility, rerunValues: async () => ({ state: "available", snapshot }),
    previewRerunWarnings: async input => RerunWarningWireSchema.parse({ workflowId: descriptor.id, rerun: { source: RerunWarningRequestSchema.parse(input).source, warnings: [], warningDigest: h.HASH } }),
    submitStartPlan: async input => { const plan = StartPlanRequestSchema.parse(input); plans.push(plan); return proposal(plan); },
  }), { workflows: [workflow], panelWorkflowId: descriptor.id, rerunSource: source });
  await h.settle();
  assert.equal(plans.length, 0);
  await dialog.press("2 Start"); await dialog.press("Start live run");
  assert.deepEqual(plans[0]?.workbookReferences, [{ entry: 1, libraryId: entry.libraryId, sheetId: "first", expectedVersion: 2 }]);
});

it("lists a row without a lookup key as skipped and runs the rest", async () => {
  let planned: StartPlanRequest | undefined;
  const blank = SavedWorkbookSchema.parse({ ...currentWorkbook, workbook: { ...currentWorkbook.workbook, sheets: currentWorkbook.workbook.sheets.map(sheet => ({ ...sheet,
    rows: sheet.rows.map(row => row.id === "next-row" ? { ...row, cells: row.cells.map(() => ({ value: "" })) } : row) })) } });
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: async () => blank, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input); return proposal(planned);
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle(); await chooseCurrent();
  assert.match(dialog.text(), /1 person from First, 1 skipped/u); assert.match(dialog.text(), /Skipped: The lookup key is blank\./u);
  await mode("rehire");
  await dialog.press("Next"); await dialog.press("Start live run");
  assert.equal(planned?.submissions.length, 1);
  assert.deepEqual(planned?.workbookReferences?.map(reference => reference.selectedRow), [{ sheetId: "first", rowId: "same-row" }]);
});
