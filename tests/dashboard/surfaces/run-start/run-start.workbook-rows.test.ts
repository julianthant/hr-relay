// @vitest-environment jsdom
import { SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { launchModes } from "../../../../src/backend/runs/start/launch-modes.js";
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { RerunValuesRequestSchema, RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { RunStartDialog, type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";

import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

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
const workflow: RunStartWorkflow = { ...h.WORKFLOWS[0], launchModes: launchModes(descriptor), workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  requiredWorkbookFields: [...descriptor.requiredWorkbookFields], workbookReference: descriptor.workbookReference,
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
  return StartPlanWireSchema.parse({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), workflowId: descriptorId, dryRun: request.dryRun, priority: request.priority,
    ...(request.rerunSource ? { rerun: { source: request.rerunSource, warnings: [], warningDigest: h.HASH, acknowledgment: request.warningAcknowledgment } } : {}),
    planned: request.submissions.flatMap((_, index) => partial && index === 1 ? [] : [{ logicalKey: `entry-${index}`, title: `Row ${index + 1}`, matchKey: `row-${index}`,
      workbookReferences: (request.workbookReferences ?? []).filter(reference => reference.entry === index + 1).map(reference => ({ libraryId: reference.libraryId, version: reference.expectedVersion, worksheets: entry.worksheets.filter(sheet => sheet.id === reference.sheetId).map(sheet => ({ sheetId: sheet.id, name: sheet.name })), type: entry.type,
        ...(reference.selectedRow ? { selectedRow: reference.selectedRow } : {}) })),
    }]), refused: partial ? [{ entry: 2, code: "active-run-exists", message: "Duplicate email refused" }] : [],
  });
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
  const press = async (name: string) => {
    const button = h.buttons().find(button => h.buttonName(button) === name); assert.ok(button, name);
    await act(async () => button.click());
  };
  await press("Next"); for (let wait = 0; wait < 6; wait += 1) await h.settle();
  if (path === "restored route") {
    const live = h.buttons().find(button => h.buttonName(button) === "Start live run");
    assert.ok(live?.disabled);
    assert.match(document.body.textContent ?? "", /Cannot verify remote I-9 creation/u);
    const preview = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent === "Dry run");
    assert.ok(preview && !preview.checked && !preview.disabled);
    await act(async () => preview.click());
  }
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
  assert.equal(planned.dryRun, false);
  assert.deepEqual(planned.submissions, [{ email: "duplicate@example.test", mode: "rehire" }, { email: "duplicate@example.test", mode: "rehire" }]);
  assert.deepEqual(planned.workbookReferences?.map(reference => [reference.entry, reference.libraryId, reference.expectedVersion, reference.selectedRow]), [
    [1, "roster", 1, { sheetId: "first", rowId: "same-row" }], [2, "roster", 1, { sheetId: "first", rowId: "next-row" }],
  ]);
  assert.match(dialog.text(), /First · Row 3: duplicate@example\.test already has a run in progressGo to queue/u);
  assert.doesNotMatch(dialog.text(), /Duplicate email refused/u, "the refusal notice is one plain sentence, never the server text");
});

it("sends the original envelope again after an unknown result and plans again after a later mode edit", async () => {
  const commands: unknown[] = [];
  const planned: StartPlanRequest[] = [];
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, submitStartPlan: async input => {
    planned.push(StartPlanRequestSchema.parse(input));
    return proposal(StartPlanRequestSchema.parse(input));
  }, executeCommand: async input => {
    commands.push(input);
    throw new Error("Reply lost after dispatch");
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  const startAgain = (label: string) => vi.waitFor(() => assert.equal(dialog.disabled(label), false), { timeout: 10_000 });
  await h.settle();
  await chooseCurrent();
  await mode("new-hire");
  await dialog.press("Next");
  await dialog.press("Start dry run");
  await startAgain("Start dry run");
  assert.equal(window.sessionStorage.length, 0);
  await dialog.press("Start dry run");
  await startAgain("Start dry run");
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[1], commands[0]);
  assert.equal(planned.length, 1);
  await dialog.press("1 Input");
  await mode("rehire");
  await dialog.press("Next");
  await dialog.press("Start live run");
  await startAgain("Start live run");
  assert.deepEqual(planned.map(request => request.dryRun), [true, false]);
  assert.deepEqual(planned.map(request => request.submissions), ["new-hire", "rehire"].map(chosen => [{ email: "duplicate@example.test", mode: chosen }, { email: "duplicate@example.test", mode: chosen }]));
});

it("runs every row of both selected sheets and pins each row to its own sheet", async () => {
  let planned: StartPlanRequest | undefined;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input); return proposal(planned);
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle(); await chooseCurrent();
  await h.chooseWorksheets(["First", "Second"]);
  assert.equal(savedRows().length, 4);
  await dialog.press("Next");
  await dialog.press("Start dry run");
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

it.each(["new-hire", "rehire"])("checks retained %s input before restarting an interrupted run", async mode => {
  const { source, snapshot } = rerunSnapshot();
  const retained = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, outcome: "interrupted" },
    sourceInput: { state: "available", value: { mode, email: "source@example.test" } }, retainedSteps: [] });
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, rerunValues: async () => ({ state: "available", snapshot: retained }) }),
    { workflows: [workflow], panelWorkflowId: descriptorId, rerunSource: source });
  await h.settle();
  await dialog.press("Next"); assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Start live run"), mode === "new-hire");
  if (mode === "new-hire") assert.match(dialog.text(), /Cannot verify remote I-9 creation/u);
});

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
  await dialog.press("Next"); assert.equal(dialog.stage(), "Start");
  await dialog.press("Start live run"); assert.ok(planned);
  assert.equal(planned.dryRun, false);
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
  await dialog.press("Next"); assert.equal(dialog.stage(), "Start");
  await dialog.press("Start live run");
  assert.equal(plans[0]?.dryRun, false);
  assert.deepEqual(plans[0]?.workbookReferences, [{ entry: 1, libraryId: entry.libraryId, sheetId: "first", expectedVersion: 2 }]);
});

it("names the submitted person when a skipped row sits before a server refusal", async () => {
  const mixed = SavedWorkbookSchema.parse({ ...currentWorkbook, workbook: { ...currentWorkbook.workbook, sheets: currentWorkbook.workbook.sheets.map(sheet => ({ ...sheet,
    rows: [{ id: "header", cells: descriptor.requiredWorkbookFields.map(value => ({ value })) },
      { id: "valid-a", cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === "email" ? "first@example.test" : "" })) },
      { id: "bad-b", cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === "email" ? "not-an-email" : "" })) },
      { id: "valid-c", cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === "email" ? "third@example.test" : "" })) }] })) } });
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: async () => mixed,
    submitStartPlan: async input => proposal(StartPlanRequestSchema.parse(input), true) }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle();
  await chooseCurrent();
  await mode("new-hire");
  await dialog.press("Next");
  await dialog.press("Start dry run");
  assert.match(dialog.text(), /third@example\.test already has a run in progressGo to queue/u);
  assert.doesNotMatch(dialog.text(), /not-an-email already has a run in progress/u);
});

it("keeps one valid saved row interactive and shows skipped rows at Start", async () => {
  let planned: StartPlanRequest | undefined;
  const mixed = SavedWorkbookSchema.parse({ ...currentWorkbook, workbook: { ...currentWorkbook.workbook, sheets: currentWorkbook.workbook.sheets.map(sheet => ({ ...sheet,
    rows: [{ id: "header", cells: descriptor.requiredWorkbookFields.map(value => ({ value })) },
      { id: "valid-a", cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === "email" ? "first@example.test" : "" })) },
      { id: "bad-b", cells: descriptor.requiredWorkbookFields.map(fieldId => ({ value: fieldId === "email" ? "not-an-email" : "" })) }] })) } });
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: async () => mixed, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input);
    return proposal(planned);
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle();
  await chooseCurrent();
  await mode("new-hire");
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Start");
  assert.match(dialog.text(), /1 skipped/u);
  assert.match(dialog.text(), /First · Row 3/u);
  assert.match(dialog.text(), /not-an-email/u);
  await dialog.press("Customize steps");
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  assert.doesNotMatch(dialog.text(), /Typed values fit one person; 2 are entered/u);
  assert.match(dialog.text(), /1 skipped/u);
  await dialog.press("Start dry run");
  const plan = document.body.querySelector("#run-start-plan");
  const skipped = document.body.querySelector('[aria-label="Skipped spreadsheet rows"]');
  assert.ok(plan);
  assert.ok(skipped);
  assert.equal(Boolean(plan.compareDocumentPosition(skipped) & Node.DOCUMENT_POSITION_FOLLOWING), true);
  assert.match(dialog.text(), /1 skipped/u);
  assert.equal(planned?.priority, "interactive");
  assert.equal(planned?.submissions.length, 1);
});

it("lists a row without a lookup key as skipped and runs the rest", async () => {
  let planned: StartPlanRequest | undefined;
  const blank = SavedWorkbookSchema.parse({ ...currentWorkbook, workbook: { ...currentWorkbook.workbook, sheets: currentWorkbook.workbook.sheets.map(sheet => ({ ...sheet,
    rows: sheet.rows.map(row => row.id === "next-row" ? { ...row, cells: row.cells.map(() => ({ value: "" })) } : row) })) } });
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: async () => blank, submitStartPlan: async input => {
    planned = StartPlanRequestSchema.parse(input);
    return proposal(planned);
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  await h.settle();
  await chooseCurrent();
  assert.match(dialog.text(), /1 person from First, 1 skipped/u); assert.match(dialog.text(), /Skipped: The lookup key is blank\./u);
  await dialog.press("Next");
  await dialog.press("Start dry run");
  assert.equal(planned?.submissions.length, 1);
  assert.deepEqual(planned?.workbookReferences?.map(reference => reference.selectedRow), [{ sheetId: "first", rowId: "same-row" }]);
});

it("launches OnBase employee submissions from the selected worksheet with exact row identities", async () => {
  const lookup = DESCRIPTORS.find(flow => flow.id === "onbase-lookup");
  assert.ok(lookup?.surfaces.inputRun);
  const lookupWorkflow: RunStartWorkflow = { ...h.WORKFLOWS[0], launchModes: launchModes(lookup), workflowId: lookup.id, label: lookup.label, version: lookup.version,
    requiredWorkbookFields: [], workbookCheck: lookup.workbookCheck, steps: projectStartSteps(lookup),
    inputRun: { state: "present", surface: lookup.surfaces.inputRun } };
  const roster = SavedWorkbookSchema.parse({ ...currentWorkbook, workbook: { ...currentWorkbook.workbook,
    sheets: currentWorkbook.workbook.sheets.map(sheet => ({ ...sheet, width: 1,
      columnBindings: [{ id: "eid", sourceColumn: 0, sourceHeader: "Employee ID", fieldId: "eid", basis: "manual" }],
      rows: [{ id: "header", cells: [{ value: "Employee ID" }] }, ...["10000001", "", "10000002", "10000002", "10000003"].map((value, index) => ({ id: `row-${index}`, cells: [{ value }] }))],
    })) } });
  const compatible = projectWorkbookCompatibility([lookup], [{ libraryId: entry.libraryId, version: entry.version, origin: { kind: "local" }, removed: false,
    sheets: roster.workbook.sheets.map(sheet => ({ id: sheet.id, name: sheet.name, mappings: [{ fieldId: "eid", column: 0, basis: "manual" }] })) }]);
  let planned: StartPlanRequest | undefined;
  let issued = 0;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: async () => roster, workbookCompatibility: async () => compatible,
    submitStartPlan: async input => {
      planned = StartPlanRequestSchema.parse(input);
      const response = proposal(planned);
      return StartPlanWireSchema.parse({ ...response, workflowId: lookup.id, planned: response.planned.map(item => ({ ...item,
        workbookReferences: item.workbookReferences?.map(reference => ({
          ...reference, type: { id: "reference-check", name: "Roster", keyFieldId: "eid", fields: ["eid"], defaultWorkbookId: null },
        })) })) });
    },
    executeCommand: async () => {
      issued += 1;
      return h.APPLIED;
    },
  }), { workflows: [lookupWorkflow], panelWorkflowId: lookup.id });
  await h.settle();
  await chooseCurrent();
  assert.match(dialog.text(), /2 people from First, 3 skipped/u);
  await dialog.press("Next");
  await dialog.press("Start run");
  assert.ok(planned, dialog.text());
  assert.equal(issued, 1, dialog.text());
  assert.deepEqual(planned.submissions, [{ emplId: "10000001" }, { emplId: "10000003" }]);
  assert.deepEqual(planned?.workbookReferences, [0, 4].map((index, entryIndex) => ({ typeId: "reference-check", entry: entryIndex + 1,
    libraryId: "roster", sheetId: "first", expectedVersion: 1, selectedRow: { sheetId: "first", rowId: `row-${index}` } })));
});

it("shows only the spinner while saved rows load, and one sentence with its button when they fail", async () => {
  let fail: (error: Error) => void = () => undefined;
  const dialog = await h.openDialog(h.stubClient({ ...libraryReads, workbookOpen: () => new Promise((_resolve, reject) => { fail = reject; }) }),
    { workflows: [workflow], panelWorkflowId: descriptor.id });
  const alerts = () => [...document.querySelectorAll('[role="dialog"] [role="alert"]')].map(alert => alert.querySelector("span")?.textContent);
  await h.settle();
  await chooseCurrent();
  assert.ok(document.querySelector('[role="status"][aria-label="Loading saved rows"]'), dialog.text());
  assert.deepEqual(alerts(), []);
  await act(async () => fail(new Error("offline")));
  await h.settle();
  assert.deepEqual(alerts(), [`Could not read ${entry.name}`]);
  assert.ok(h.buttons().some(button => h.buttonName(button) === "Retry"));
});
