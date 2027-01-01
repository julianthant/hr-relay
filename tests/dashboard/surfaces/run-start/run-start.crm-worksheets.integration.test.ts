// @vitest-environment jsdom
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { act, createElement, createRef, useImperativeHandle } from "react";
import { setSpreadsheetColumnField } from "../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-column-import-model.js";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { useWorkbookSession } from "../../../../src/dashboard/state/spreadsheet-wiring-adapter.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../../src/dashboard/app/workflow-sources.js";
import { DashboardAccessContext, useDashboardClient } from "../../../../src/dashboard/state/client-context-model.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { previewRunInput } from "../../../../src/dashboard/surfaces/run-start/run-start-input-preview.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { PROCESS_EID_ROSTER_FIELDS, PROCESS_EID_ROSTER_TYPE } from "../../../../src/models/workflows/process-eid/roster.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { afterAll, afterEach, it } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { parseRunWorkbookReference } from "../../../../src/models/dashboard/workbooks.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../../src/models/workflows/crm-doc-download/documents.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../../support/helpers/backend/command-kernel-harness.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
const profiles = createProfileFixtureSet();
const world = createCommandKernelTestWorld(profiles.create);
afterAll(() => profiles.close());
afterEach(async () => {
  await h.cleanup();
  while (world.openDatabases.length) world.openDatabases.pop()!.close();
  while (world.profiles.length) await world.profiles.pop()!.close();
  while (world.roots.length) rmSync(world.roots.pop()!, { recursive: true, force: true });
});

const crm = DESCRIPTORS.find(flow => flow.id === "crm-doc-download"); assert.ok(crm?.surfaces.inputRun);
const crmFlow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: crm.id, label: crm.label, version: crm.version,
  requiredWorkbookFields: [...crm.requiredWorkbookFields], workbookReference: crm.workbookReference,
  steps: projectStartSteps(crm), rows: projectStartRows(crm).map(startRowWire), inputRun: { state: "present", surface: crm.surfaces.inputRun } };
const EMAIL = "hire@example.test";
const SECOND_EMAIL = "second@example.test";
const KEEP_ONE = "Keep at least one worksheet selected or remove the spreadsheet.";
const worksheetItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
const worksheetStates = () => worksheetItems().map(item => {
  const description = item.getAttribute("aria-describedby");
  assert.equal(item.getAttribute("aria-disabled") === "true", description !== null);
  return [item.textContent, item.getAttribute("aria-checked"), description === null ? null : document.getElementById(description)?.textContent];
});
function worksheetItem(name: string) {
  const item = worksheetItems().find(node => node.textContent === name);
  assert.ok(item, `no worksheet ${name}`);
  return item;
}
async function clickWorksheet(name: string) {
  await act(async () => { worksheetItem(name).click(); });
  await h.settle();
}
async function pressWorksheet(name: string, key: string) {
  const item = worksheetItem(name);
  await act(async () => { item.focus(); });
  for (const type of ["keydown", "keyup"]) {
    await act(async () => { item.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true })); });
  }
  await h.settle();
}

it.each([false, true])("captures each chosen worksheet when starting CRM Document Download with manual records %s", async manual => {
  const f = await world.createHarness(undefined, { descriptors: [crm] });
  const repository = f.database.authority.workbooks;
  const library = createWorkbookLibraryService({ repository, clock: f.clock, sync: unexpectedWorkbookSync });
  const sheet = (id: string) => ({ id, name: id, width: CRM_DOCUMENT_ROSTER_FIELDS.length, hidden: [], headerRow: 1,
    columnBindings: CRM_DOCUMENT_ROSTER_FIELDS.map((fieldId, index) => ({ id: `${id}-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: `${id}-header`, cells: CRM_DOCUMENT_ROSTER_FIELDS.map(value => ({ value })) },
      { id: `${id}-person`, cells: [EMAIL, "Ada", "Lovelace", null, "Ada", "Lovelace", null].map(value => ({ value })) },
      { id: `${id}-second-person`, cells: [SECOND_EMAIL, "Grace", "Hopper", null, "Grace", "Hopper", null].map(value => ({ value })) }] });
  const saved = library.create({ name: "Contact roster.xlsx", themes: [], hasFormulas: false, sheets: ["Nov 2", "Nov 9", "Nov 16"].map(sheet) });
  repository.putType({ id: crm.workbookReference!.id, name: "Onboarding roster", keyFieldId: crm.workbookReference!.keyFieldId, fields: [...CRM_DOCUMENT_ROSTER_FIELDS], defaultWorkbookId: null });
  assert.equal(library.operatorOperation(saved.libraryId, "declare", { kind: "metadata", expectedVersion: saved.version,
    metadata: { typeId: crm.workbookReference!.id, sharePoint: null } }).state, "applied");
  const config = f.database.authority.runtimeConfig.get(); assert.ok(config);
  const planner = createStartPlanService({ authority: f.database, authorityRead: f.database, clock: f.clock, ids: f.plannerIds,
    descriptors: { resolve: id => id === crm.id ? crm : undefined }, planTtlMs: 600_000, workbooks: library,
    configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId, plannedBy: "local-operator" });
  let planned: unknown;
  const dialog = await h.openDialog(h.stubClient({
    workbookList: async () => [], workbookCatalog: async () => repository.catalog(), workbookTypes: async () => repository.types(),
    workbookOpen: async (libraryId: string) => library.read(libraryId),
    workbookCompatibility: async () => library.compatibility([{ id: crm.id, label: crm.label, requiredWorkbookFields: crm.requiredWorkbookFields, workbookReference: crm.workbookReference }]),
    submitStartPlan: async input => { planned = StartPlanRequestSchema.parse(input); return StartPlanWireSchema.parse(planner.plan(planned)); },
    executeCommand: async input => CommandResultSchema.parse(f.kernel.execute(StartCommandRequestSchema.parse(input))),
  }), { workflows: [crmFlow], panelWorkflowId: crm.id });
  await h.settle();
  const open = (label: string) => [...document.body.querySelectorAll("button")].find(button => h.buttonName(button) === label);
  const pickSpreadsheet = open("Add spreadsheet"); assert.ok(pickSpreadsheet);
  await act(async () => { pickSpreadsheet.click(); });
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a spreadsheet"]'); assert.ok(search);
  const setValue: { set?: (this: unknown, value: string) => void } | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  await act(async () => { setValue?.set?.call(search, "Contact"); search.dispatchEvent(new Event("input", { bubbles: true })); });
  const row = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes("Contact roster")); assert.ok(row);
  await act(async () => { row.click(); }); await h.settle();
  const menu = open("Contact roster.xlsx worksheets, Nov 16"); assert.ok(menu, h.buttons().map(button => h.buttonName(button)).join(" / "));
  await act(async () => { menu.click(); });
  assert.deepEqual(worksheetStates(), [["Nov 16", "true", KEEP_ONE], ["Nov 9", "false", null], ["Nov 2", "false", null]]);
  await pressWorksheet("Nov 16", "Enter");
  await pressWorksheet("Nov 16", " ");
  await clickWorksheet("Nov 16");
  assert.deepEqual(worksheetStates()[0], ["Nov 16", "true", KEEP_ONE], "the only worksheet stays chosen");
  assert.equal(dialog.disabled("Remove Contact roster.xlsx"), false);
  const both = [["Nov 16", "true", null], ["Nov 9", "false", null], ["Nov 2", "true", null]];
  await clickWorksheet("Nov 2");
  assert.deepEqual(worksheetStates(), both);
  assert.equal(document.body.textContent?.includes(KEEP_ONE), false);
  await clickWorksheet("Nov 16");
  assert.deepEqual(worksheetStates(), [["Nov 16", "false", null], ["Nov 9", "false", null], ["Nov 2", "true", KEEP_ONE]]);
  await clickWorksheet("Nov 16");
  assert.deepEqual(worksheetStates(), both);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await dialog.type(manual ? `${EMAIL}; ${SECOND_EMAIL}` : EMAIL); await dialog.press("Next");
  const firstRecord = `fixture | | ${EMAIL} |`;
  const typedRecords = `${firstRecord}; second | | ${SECOND_EMAIL} |`;
  if (manual) {
    await dialog.press("Customize steps"); await dialog.press("Next");
    for (const label of ["Find latest CRM records", "Resolve worksheet rows", "Download CRM documents", "Package worksheet archives"]) {
      assert.equal(dialog.disabled(`Include ${label}`), false, label);
    }
    assert.ok(dialog.text().includes("Also omits: Download CRM documents"), dialog.text());
    await dialog.press("Resolve worksheet rows");
    assert.equal(dialog.disabled("Include Download CRM documents"), true);
    assert.ok(dialog.text().includes("Omitted with Resolve worksheet rows."), dialog.text());
    assert.equal(dialog.disabled("Include Package worksheet archives"), false);
    assert.ok(dialog.text().includes("Turn off Package worksheet archives if done by hand."), dialog.text());
    await dialog.press("Package worksheet archives");
    assert.ok(dialog.text().includes("Done outside Relay."), dialog.text());
    await dialog.press("Resolve worksheet rows");
    assert.equal(dialog.disabled("Include Download CRM documents"), false);
    await dialog.press("Package worksheet archives");
    await dialog.press("Download CRM documents");
    assert.ok(dialog.text().includes("Needs Download CRM documents. Turn off if done by hand."), dialog.text());
    assert.equal(dialog.disabled("Start run"), true);
    await dialog.press("Download CRM documents");
    await dialog.press("Find latest CRM records");
    assert.equal(dialog.disabled("Start run"), true);
    for (const [description, records] of [
      ["malformed email", "fixture | | malformed |"],
      ["duplicate record ID", `${firstRecord}; fixture | | ${SECOND_EMAIL} |`],
      ["incomplete batch", firstRecord],
      ["mismatched identity", `${firstRecord}; second | | other@example.test |`],
    ]) {
      await dialog.fill("CRM records", records);
      assert.equal(dialog.disabled("Start run"), true, description);
      assert.equal(planned, undefined, description);
      assert.deepEqual(f.database.authority.runs.listByWorkflow(crm.id), [], description);
    }
    assert.ok(dialog.text().includes("CRM records: match the requested people in input order."), dialog.text());
    await dialog.fill("CRM records", typedRecords);
    assert.equal(dialog.disabled("Start run"), false);
  }
  await dialog.press("Start run");
  assert.deepEqual(StartPlanRequestSchema.parse(planned).stepOmissions, manual ? [{ step: "search-records", facts: { records: typedRecords } }] : undefined);
  const runs = f.database.authority.runs.listByWorkflow(crm.id);
  assert.equal(runs.length, 1);
  const references = (runs[0].input.workbookReferences ?? []).map(bound => parseRunWorkbookReference(bound));
  assert.deepEqual(references.map(reference => reference.snapshot.worksheets.map(worksheet => worksheet.sheetId)), [["Nov 2"], ["Nov 16"]]);
  assert.deepEqual(references.map(reference => reference.snapshot.rows[0]?.matches.length), [1, 1]);
});

const journey = createRunJourneyWorld();
afterEach(journey.cleanup, 60_000);

it("selects the mapped sample roster without typing, keeps its version on return and blocks Next after removal", async () => {
  const relay = await journey.open();
  const { client } = relay;
  assert.equal((await client.readProfileSession()).state, "active");
  const name = "Sample Onboarding Tracker.xlsx";
  const other = "Sample Work Study Roster.xlsx";
  const tracker = await relay.importSpreadsheet({ name, sheet: "Roster", fields: [...PROCESS_EID_ROSTER_FIELDS, "fullName", ...CRM_DOCUMENT_ROSTER_FIELDS],
    rows: [["Sammy Synthetic", "T009000001", "", "Sam Synthetic", "sam.synthetic@example.test", "Sam", "Synthetic", "", "Sammy", "Synthetic", ""]] });
  await relay.importSpreadsheet({ name: other, sheet: "Awards", fields: ["eid"], rows: [["10000001"]] });
  const entry = (await client.workbookCatalog()).find(book => book.name === name);
  assert.equal(entry?.libraryId, tracker.libraryId);
  assert.equal(entry?.version, tracker.expectedVersion);
  const compatible = await client.workbookCompatibility();
  for (const id of [crm.id, "process-eid"]) {
    const sources = compatible.workflows.find(item => item.workflowId === id)?.sources;
    assert.deepEqual(sources, [{ libraryId: tracker.libraryId, sheetId: tracker.sheetId, version: tracker.expectedVersion, sheetName: "Roster" }]);
  }
  const entries = parseWorkflows((await client.bootstrap()).workflows);
  assert.deepEqual(entries.find(entry => entry.id === "process-eid")?.start.launchModes, { state: "live", supportsDryRun: false });
  const workflows = launchWorkflows(entries);
  const flow = workflows.find(item => item.workflowId === "process-eid");
  assert.ok(flow?.inputRun.state === "present");
  assert.deepEqual(previewRunInput(flow.inputRun.surface, "").submissions, [{ source: "roster" }]);
  assert.deepEqual(flow.workbookReference?.optionalFields, ["fullName"]);
  const dialog = await h.openDialog(client, { workflows: [flow], panelWorkflowId: flow.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: "sample" }, child));
  const body = () => document.body;
  await relay.press(body, /^Add spreadsheet$/u);
  assert.equal(document.querySelectorAll("textarea").length, 0);
  assert.match(dialog.text(), /Lived name.*Transaction.*Employee ID.*Optional: Legal name/iu);
  assert.equal(dialog.disabled("Next"), true);
  await relay.type(body, "Find a spreadsheet", other);
  const disabled = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes(other));
  assert.equal(disabled?.getAttribute("aria-disabled"), "true");
  await act(async () => { disabled?.click(); });
  assert.equal(dialog.disabled("Next"), true);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await h.chooseReference(name);
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Start");
  assert.doesNotMatch(dialog.text(), /Dry run/u);
  assert.equal(flow.launchHold, undefined);
  assert.ok(dialog.text().includes(name));
  assert.match(dialog.text(), /Worksheets.*Roster/u);
  assert.equal(dialog.disabled("Start run"), true, "the injected sample access disables Start");
  await dialog.press("1 Input");
  assert.equal(dialog.disabled(`${name} worksheets, Roster`), false);
  await dialog.press(`Remove ${name}`);
  assert.equal(dialog.disabled("Next"), true);
  assert.equal((await client.workbookOpen(tracker.libraryId)).version, tracker.expectedVersion);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("locks the saved Process EID worksheet on Queue Rerun even when a newer worksheet is available", async () => {
  const relay = await journey.open();
  const { client, stored } = relay;
  assert.equal((await client.readProfileSession()).state, "active");
  const roster = await relay.importSpreadsheet({ name: "Hiring tracker", sheet: "Roster", fields: PROCESS_EID_ROSTER_FIELDS,
    rows: [["Jordan Sampleworker", "T009000001", "10000001"]] });
  const runId = await relay.start("process-eid", { source: "roster" }, { workbookReferences: [roster] });
  await relay.ends(runId, "done");
  const saved = await client.workbookOpen(roster.libraryId);
  const [sheet] = saved.workbook.sheets;
  const book = await client.workbookSave(roster.libraryId, saved.version, {
    ...saved.workbook, sheets: [sheet, { ...sheet, id: "later", name: "New intake" }],
  });
  assert.equal(book.version, roster.expectedVersion + 1);
  const runs = stored.runs();
  await relay.show(runId);
  await relay.press(() => document.querySelector(`[data-demo-row-id="${runId}"]`), /^Rerun$/u);
  const row = await relay.queueRow(runId);
  const response = await client.rerunValues({ runId, expectedVersion: row.rowRevision });
  assert.ok(response.state === "available");
  assert.equal(response.snapshot.source.workflow, "process-eid");
  assert.equal(response.snapshot.retainedSteps, undefined);
  assert.deepEqual(response.snapshot.spreadsheets, [{ typeId: PROCESS_EID_ROSTER_TYPE, libraryId: roster.libraryId, sheetId: roster.sheetId }]);
  const dialog = () => document.querySelector('[role="dialog"]');
  await relay.press(dialog, /^Hiring tracker worksheets, Roster$/u);
  const choices = () => [...document.querySelectorAll<HTMLElement>('[aria-label="Hiring tracker worksheets"] [role="menuitemcheckbox"]')];
  assert.deepEqual(choices().map(item => [item.textContent, item.getAttribute("aria-checked"), item.getAttribute("aria-disabled")]),
    [["New intake", "false", "true"], ["Roster", "true", "true"]]);
  assert.equal(dialog()?.querySelectorAll("textarea").length, 0);
  const search = document.querySelector('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await relay.waitFor(() => choices().length === 0 ? true : undefined, "the worksheet menu to close");
  await relay.press(dialog, /^Next$/u);
  assert.match(dialog()?.textContent ?? "", /Hiring tracker.*Worksheets.*Roster/u);
  assert.deepEqual(stored.runs(), runs);
  assert.equal(stored.writeIntents(), 0);
}, 180_000);

it("blocks Next when a saved Process EID roster loses its transaction mapping", async () => {
  const relay = await journey.open();
  const { client, stored } = relay;
  const name = "Hiring tracker";
  const { libraryId, expectedVersion } = await relay.importSpreadsheet({ name, sheet: "Roster", fields: PROCESS_EID_ROSTER_FIELDS,
    rows: [["Jordan Sampleworker", "T009000001", "10000001"]] });
  const screen = createDashboardAppMount();
  const editor = createRef<ReturnType<typeof useWorkbookSession>>();
  function WorkbookEditor() {
    const session = useWorkbookSession(useDashboardClient());
    useImperativeHandle(editor, () => session, [session]);
    return null;
  }
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (label: string) => [...dialog()?.querySelectorAll("button") ?? []].find(item => h.buttonName(item) === label);
  try {
    const workflowComposition = () => ({ ...PRODUCT_WORKFLOW_COMPOSITION, harness: { Host: WorkbookEditor } });
    await screen.mountSurface(client, createElement(DashboardApp, { workflowComposition }));
    await relay.press(() => document.querySelector('[aria-label="Queue header"]'), /^Start run$/u);
    await relay.press(dialog, /^Process EID$/u);
    await relay.waitFor(() => button("Add spreadsheet")?.disabled === false ? true : undefined, "the workbook catalog");
    await h.chooseReference(name);
    assert.equal(button("Hiring tracker worksheets, Roster")?.disabled, false);
    assert.equal(button("Next")?.disabled, false);

    const session = editor.current;
    assert.ok(session);
    await act(async () => {
      await session.open(libraryId);
      const draft = session.draft(libraryId);
      assert.ok(draft);
      const [sheet] = draft.document.sheets;
      const column = PROCESS_EID_ROSTER_FIELDS.indexOf("transactionNumber");
      const workbook = { ...draft.document, sheets: [setSpreadsheetColumnField(sheet, column, null)] };
      session.change(libraryId, workbook, true);
      const result = await session.save(libraryId, workbook);
      assert.ok(result.state === "confirmed");
      assert.equal(result.version, expectedVersion + 1);
    });
    const report = await client.workbookCompatibility();
    assert.deepEqual(report.workflows.find(item => item.workflowId === "process-eid")?.sources, []);
    const source = report.libraries.find(item => item.libraryId === libraryId);
    assert.deepEqual(source?.sheets[0].workflows.find(item => item.workflowId === "process-eid")?.missingFields, ["transactionNumber"]);
    await relay.waitFor(() => {
      if (session.snapshot().catalogRefreshing || button("Next")?.disabled !== true) return undefined;
      return dialog()?.textContent?.includes("Choose an available worksheet.") ? true : undefined;
    }, "Next to be disabled after refresh with the message “Choose an available worksheet.”");
    assert.deepEqual(stored.runs(), []);
    assert.equal(stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);
