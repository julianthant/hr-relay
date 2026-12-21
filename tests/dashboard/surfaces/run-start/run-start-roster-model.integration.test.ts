// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../../src/models/workflows/ocr/roster.js";
import { StandaloneOcrInput } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { standaloneOcrWorkflow } from "../../../../src/workflows/standalone-ocr/workflow.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);
const descriptor = compileWorkflow(standaloneOcrWorkflow).descriptor;
const flow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  steps: projectStartSteps(descriptor), inputRun: { state: "absent", reason: "PDF input" }, uploadRun: descriptor.surfaces.uploadRun,
  requiredWorkbookFields: descriptor.requiredWorkbookFields, workbookReference: descriptor.workbookReference };
const roster = WorkbookLibraryEntrySchema.parse({ libraryId: "roster", version: 2, name: "Roster.xlsx", updatedAt: "2026-11-01T00:00:00Z", rowCount: 2,
  worksheets: [{ id: "people", name: "People" }], metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null },
  type: { id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: [...OCR_ROSTER_FIELDS], defaultWorkbookId: "roster" },
  state: { libraryId: "roster", revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
const savedRoster = SavedWorkbookSchema.parse({ libraryId: "roster", version: roster.version, createdAt: roster.updatedAt, savedAt: roster.updatedAt, workbook: {
  name: roster.name, libraryId: "roster", themes: [], hasFormulas: false, sheets: [{ id: "people", name: "People", width: OCR_ROSTER_FIELDS.length, hidden: [],
    columnBindings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ id: `binding-${column}`, sourceColumn: column, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: OCR_ROSTER_FIELDS.map(value => ({ value })) }, { id: "person", cells: [{ value: "10800000" }, { value: "Example Person" }] }] }] } });
const ROSTER_READS: Partial<DashboardClient> = {
  workbookCatalog: async () => [roster], workbookTypes: async () => [roster.type], workbookOpen: async () => savedRoster,
  workbookCompatibility: async () => projectWorkbookCompatibility([descriptor], [{ libraryId: roster.libraryId, version: roster.version, origin: { kind: "local" }, removed: false,
    sheets: [{ id: "people", name: "People", mappings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ fieldId, column, basis: "manual" as const })) }] }]),
};
const UNREAD_LIBRARY: Partial<DashboardClient> = {
  workbookCatalog: () => new Promise(() => undefined), workbookCompatibility: () => new Promise(() => undefined), workbookTypes: async () => [roster.type],
};

function served(plans: unknown[], reads: Partial<DashboardClient> = ROSTER_READS, commands: unknown[] = []) {
  return h.stubClient({ ...reads, executeCommand: async request => { commands.push(request); return h.APPLIED; },
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
    submitStartPlan: async request => { plans.push(request); return { ...h.planResponse("5a000000-0000-4000-8000-000000000003"), workflowId: descriptor.id }; },
  });
}

async function openWithPdf(plans: unknown[], reads?: Partial<DashboardClient>, commands?: unknown[]) {
  const dialog = await h.openDialog(served(plans, reads, commands), { workflows: [flow], panelWorkflowId: flow.workflowId });
  const bytes = new TextEncoder().encode("%PDF form"), file = new File([bytes], "form.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]'); assert.ok(input);
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await h.settle();
  return dialog;
}

const radios = (name: string) => [...document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name^="${name}-"]`)];
async function choose(name: string, value: string) {
  const radio = radios(name).find(candidate => candidate.value === value); assert.ok(radio, `${name} offers ${value}`);
  await act(async () => radio.click()); await h.settle();
}
const spreadsheetPicker = () => h.buttons().some(button => ["Add spreadsheet", "Change spreadsheet"].includes(button.textContent?.trim() ?? ""));

it("offers Saved roster and No roster as one keyboard radio group, with the saved roster chosen", async () => {
  await openWithPdf([]);
  expect(radios("Roster").map(radio => [radio.value, radio.checked])).toEqual([["saved", true], ["none", false]]);
  expect(new Set(radios("Roster").map(radio => radio.name)).size).toBe(1);
  expect(radios("Roster")[0]?.closest("fieldset")?.querySelector("legend")?.textContent).toBe("Roster");
  expect(spreadsheetPicker()).toBe(true);
});

it("clears the saved roster pick, drops the spreadsheet and plans one entry with no workbook reference only on Start", async () => {
  const plans: unknown[] = [], commands: unknown[] = [];
  const dialog = await openWithPdf(plans, ROSTER_READS, commands);
  await h.chooseReference("Roster.xlsx", "People");
  expect(dialog.disabled("Next")).toBe(false);
  await choose("Roster", "none");
  expect(dialog.text()).toContain("Keep names as read. No spreadsheet is used.");
  expect(spreadsheetPicker()).toBe(false);
  expect(dialog.disabled("Next")).toBe(false);
  await dialog.press("Next");
  await choose("Form", "oath");
  expect(dialog.text()).toContain("No roster");
  expect(dialog.text()).not.toContain("Reference spreadsheet");
  expect([plans, commands]).toEqual([[], []]);
  await dialog.press("Start run");
  expect(plans).toHaveLength(1);
  expect(commands).toHaveLength(1);
  const request = StartPlanRequestSchema.parse(plans[0]);
  expect(request.workbookReferences).toBeUndefined();
  expect(request.submissions.map(submission => StandaloneOcrInput.parse(submission).rosterMode)).toEqual(["none"]);
});

it("asks for a roster spreadsheet again after switching back to the saved roster", async () => {
  const plans: unknown[] = [];
  const dialog = await openWithPdf(plans);
  await h.chooseReference("Roster.xlsx", "People");
  await choose("Roster", "none");
  await choose("Roster", "saved");
  expect(spreadsheetPicker()).toBe(true);
  expect(h.buttons().some(button => button.textContent?.trim() === "Change spreadsheet")).toBe(false);
  expect(dialog.disabled("Next")).toBe(true);
  expect(dialog.text()).toContain("Add a reference spreadsheet first.");
  expect(plans).toEqual([]);
});

it("waits for the spreadsheet library only while the saved roster is chosen", async () => {
  const dialog = await openWithPdf([], UNREAD_LIBRARY);
  expect(dialog.disabled("Next")).toBe(true);
  await choose("Roster", "none");
  expect(dialog.disabled("Next")).toBe(false);
  await choose("Roster", "saved");
  expect(dialog.disabled("Next")).toBe(true);
});
