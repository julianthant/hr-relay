// @vitest-environment jsdom
import { SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { emergencyContactModule, i9CheckStartModule } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { act, createElement, useMemo, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { FIXTURE_CHATGPT_OCR_SIGNED_OUT } from "../../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { I9CheckStartInput, I9_CHECK_REFERENCE } from "../../../../src/models/workflows/i9-check/start.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { createHash } from "node:crypto";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { emergencyContactWorkflow } from "../../../../src/workflows/emergency-contact/workflow.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import { DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext, useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { READ_ONLY_REASONS, type DashboardAccess } from "../../../../src/dashboard/state/dashboard-access-model.js";
import { runDialogUpload } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);
const descriptor = i9CheckStartModule.descriptor;
const plannedOutputs = descriptor.plannedOutputs; assert.ok(plannedOutputs);
const workflow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  steps: projectStartSteps(descriptor), inputRun: { state: "absent", reason: "PDF input" }, uploadRun: descriptor.surfaces.uploadRun,
  requiredWorkbookFields: descriptor.requiredWorkbookFields, workbookReference: descriptor.workbookReference };
const reference = WorkbookLibraryEntrySchema.parse({ libraryId: "action-history-file", version: 3, name: "Action History.xlsx", updatedAt: "2026-11-01T00:00:00Z", rowCount: 2,
  worksheets: [{ id: "history", name: "Action History" }], metadata: { typeId: I9_CHECK_REFERENCE.typeId, sharePoint: null },
  type: { id: I9_CHECK_REFERENCE.typeId, name: "Action History", keyFieldId: "eid", fields: [...I9_CHECK_REFERENCE.fields], defaultWorkbookId: "action-history-file" },
  state: { libraryId: "action-history-file", revision: 4, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
const TWO_SHEETS = [...reference.worksheets, { id: "archive", name: "Archive" }];
const workbookFor = (fields: readonly string[], worksheets: typeof reference.worksheets) => ({ name: reference.name, libraryId: reference.libraryId, themes: [], hasFormulas: false,
  sheets: worksheets.map(({ id, name }) => ({ id, name, width: fields.length, hidden: [],
    columnBindings: fields.map((fieldId, column) => ({ id: `binding-${column}`, sourceColumn: column, sourceHeader: fieldId, fieldId, basis: 'manual' as const })),
    rows: [{ id: 'header', cells: fields.map(value => ({ value })) }, { id: 'person', cells: fields.map(value => ({ value: value === 'eid' ? '10800000' : '' })) }] })) });
const compatibilityFor = (workflow: Parameters<typeof projectWorkbookCompatibility>[0][number], fields: readonly string[], worksheets: typeof reference.worksheets) => projectWorkbookCompatibility([workflow], [{ libraryId: reference.libraryId, version: reference.version, origin: { kind: 'local' }, removed: false,
  sheets: worksheets.map(({ id, name }) => ({ id, name, mappings: fields.map((fieldId, column) => ({ fieldId, column, basis: 'manual' as const })) })) }]);
function client(served: Partial<DashboardClient>, fields: readonly string[] = descriptor.requiredWorkbookFields, workflow: Parameters<typeof projectWorkbookCompatibility>[0][number] = descriptor, worksheets = reference.worksheets) {
  return h.stubClient({ workbookCatalog: async () => [{ ...reference, worksheets }], workbookCompatibility: async () => compatibilityFor(workflow, fields, worksheets),
    workbookTypes: async () => [reference.type], workbookOpen: async () => SavedWorkbookSchema.parse({
      libraryId: reference.libraryId, version: reference.version, createdAt: reference.updatedAt, savedAt: reference.updatedAt,
      workbook: workbookFor(fields, worksheets),
    }), ...served });
}
function pdf(name: string, contents: string) {
  const bytes = new TextEncoder().encode(contents), file = new File([bytes], name, { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  return file;
}
async function attach(files: readonly File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]'); assert.ok(input);
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await h.settle();
}

it.each([
  { parent: descriptor, row: "Read I-9 forms", start: "Start live run" },
  { parent: emergencyContactModule.descriptor, row: "Read emergency contact", start: "Start run" },
])("starts $parent.label with manual OCR values from the picker while subscription OCR is unavailable", async ({ parent, row, start }) => {
  const plans: unknown[] = [], commands: unknown[] = [];
  const flow: RunStartWorkflow = { ...workflow, workflowId: parent.id, label: parent.label, version: parent.version,
    steps: projectStartSteps(parent), rows: projectStartRows(parent).map(startRowWire), uploadRun: parent.surfaces.uploadRun,
    requiredWorkbookFields: parent.requiredWorkbookFields, workbookReference: parent.workbookReference };
  const dialog = await h.openDialog(client({
    checkChatGptAccount: async () => FIXTURE_CHATGPT_OCR_SIGNED_OUT,
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
    submitStartPlan: async request => {
      plans.push(request);
      const requested = StartPlanRequestSchema.parse(request), plan = h.planResponse("5a000000-0000-4000-8000-000000000001");
      return { ...plan, workflowId: parent.id, omittedSteps: requested.stepOmissions?.map(({ step }) => step),
        planned: plan.planned.map(entry => ({ ...entry, workbookReferences: TWO_SHEETS.map(({ id, name }) => ({ libraryId: reference.libraryId, version: reference.version,
          worksheets: [{ sheetId: id, name }], type: reference.type })) })) };
    },
    executeCommand: async request => { commands.push(request); return h.APPLIED; },
  }, parent.requiredWorkbookFields, parent, TWO_SHEETS), { workflows: [h.WORKFLOWS[0], flow], panelWorkflowId: h.WORKFLOW_ID });
  await dialog.press(flow.label);
  await attach([pdf("first.pdf", "%PDF first")]);
  await h.chooseReference("Action History.xlsx");
  await h.chooseWorksheets(["Action History", "Archive"]);
  await dialog.press("Next");
  if (parent.id === "emergency-contact") {
    const skip = document.querySelector<HTMLInputElement>('input[type="radio"][name^="File to OnBase-"][value="skip"]');
    assert.ok(skip);
    await act(async () => skip.click());
  }
  await dialog.press("Customize steps");
  await dialog.press("Next");
  expect(dialog.stage()).toBe("Steps");
  expect(dialog.disabled(start)).toBe(true);
  await dialog.press(`Include ${row}`);
  await dialog.fill("Original page readings", "x");
  expect(dialog.disabled(start)).toBe(true);
  expect(dialog.text()).toContain("enter one valid JSON reading per original page");
  expect(plans).toEqual([]);
  const reading = JSON.stringify({ sourcePage: 1, pageKind: "blank", readAt: "2026-11-01T00:00:00Z", record: null });
  await dialog.fill("Original page readings", reading);
  await dialog.press("Include Group records for review");
  expect(dialog.disabled("Include Review extracted records")).toBe(true);
  expect(dialog.disabled(start)).toBe(true);
  await dialog.press("Include Group records for review");
  expect(dialog.disabled("Include Review extracted records")).toBe(false);
  assert.equal(dialog.disabled(start), false, dialog.text());
  await dialog.press(start);
  expect(StartPlanRequestSchema.parse(plans.at(-1)).stepOmissions).toEqual([
    { workflow: "ocr", step: "page-readings", facts: { readings: [reading] } },
  ]);
  expect(StartPlanRequestSchema.parse(plans.at(-1)).workbookReferences?.map(({ sheetId }) => sheetId)).toEqual(["history", "archive"]);
  assert.equal(commands.length, 1, dialog.text());
  expect(StartCommandRequestSchema.parse(commands.at(-1))).toMatchObject({ requestedBy: h.ACTOR_ID, target: { workflowId: parent.id } });
});

it("uploads both original PDFs through the typed client and plans one parent with stable reading IDs", async () => {
  const uploads: string[] = [], plans: unknown[] = [];
  const served = client({ uploadOcrSource: async request => {
    uploads.push(request.fileName);
    return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: `00000000-0000-4000-8000-${String(uploads.length).padStart(12, "0")}`, mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
  }, submitStartPlan: async request => { plans.push(request); const plan = h.planResponse("5a000000-0000-4000-8000-000000000001");
    const plannedRequest = StartPlanRequestSchema.parse(request);
    return { ...plan, workflowId: descriptor.id, planned: plan.planned.map(entry => ({ ...entry,
      outputs: [...plannedOutputs(I9CheckStartInput.parse(plannedRequest.submissions[0]), [])],
      workbookReferences: [{ libraryId: reference.libraryId, version: reference.version,
        worksheets: [{ sheetId: "history", name: "Action History" }], type: reference.type }],
    })) }; } });
  const dialog = await h.openDialog(served, { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  expect(dialog.disabled("Next")).toBe(true);
  expect(document.querySelector("textarea")).toBeNull();
  const pdfPicker = document.querySelector('[role="region"][aria-label="PDF documents"]');
  expect(pdfPicker?.querySelector("h4")?.textContent).toBe("PDF documents");
  expect(pdfPicker?.querySelector("button")?.textContent).toBe("Add PDFs");
  await attach([pdf("first.pdf", "%PDF first"), pdf("second.pdf", "%PDF second")]);
  expect(uploads).toEqual(["first.pdf", "second.pdf"]);
  expect(dialog.text()).toContain("2 PDFs selected");
  expect(dialog.disabled("Next")).toBe(true);
  await h.chooseReference('Action History.xlsx', 'Action History');
  expect(dialog.disabled("Next")).toBe(false);
  await dialog.press("Next");
  expect(dialog.text()).toContain("Action History.xlsx");
  expect(dialog.text()).not.toContain("Action History.xlsx ·");
  await dialog.press("Start live run");
  expect(plans).toHaveLength(1);
  const request = StartPlanRequestSchema.parse(plans[0]);
  expect(request.submissions).toHaveLength(1);
  expect(request.workbookReferences).toEqual([{ entry: 1, libraryId: reference.libraryId, sheetId: 'history', expectedVersion: 3 }]);
  const input = I9CheckStartInput.parse(request.submissions[0]);
  expect(input.documents.map(file => file.fileName)).toEqual(uploads);
  expect(new Set(input.documents.map(file => file.readingId)).size).toBe(2);
  expect(dialog.text()).not.toContain("I-9 Check results");
  expect(dialog.text()).not.toContain("One row per person after review");
  expect(request.dryRun).toBe(false);
});

it("offers the Dry run switch for the PDF workflow and plans and confirms a dry run", async () => {
  const plans: unknown[] = [];
  const dryWorkflow = { ...workflow, uploadRun: { ...workflow.uploadRun, supportsDryRun: true } } as RunStartWorkflow;
  const served = client({ uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
    artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
  submitStartPlan: async request => { plans.push(request); const plan = h.planResponse("5a000000-0000-4000-8000-000000000001");
    return { ...plan, workflowId: descriptor.id, dryRun: true, planned: plan.planned.map(entry => ({ ...entry, outputs: [],
      workbookReferences: [{ libraryId: reference.libraryId, version: reference.version,
        worksheets: [{ sheetId: "history", name: "Action History" }], type: reference.type }] })) }; } });
  const dialog = await h.openDialog(served, { workflows: [dryWorkflow], panelWorkflowId: dryWorkflow.workflowId });
  await attach([pdf("first.pdf", "%PDF first")]);
  await h.chooseReference('Action History.xlsx', 'Action History');
  await dialog.press("Next");
  const dryRunSwitch = [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
  assert.ok(dryRunSwitch, "Dry run switch is missing");
  expect(dryRunSwitch.closest(".ds-run-row")?.textContent).toContain("Dry run");
  expect(dryRunSwitch.closest(".ds-run-row")?.textContent).toContain("No submission or saving");
  await act(async () => dryRunSwitch.click()); await h.settle();
  expect(dialog.text()).toContain("Start dry run");
  await dialog.press("Start dry run");
  expect(StartPlanRequestSchema.parse(plans[0]).dryRun).toBe(true);
  expect(dialog.text()).not.toContain("I-9 Check results");
});

it("holds Continue until the required reference spreadsheet is chosen and shows it on the last stage", async () => {
  const plans: unknown[] = [];
  const dialog = await h.openDialog(client({ uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
    artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
  submitStartPlan: async request => { plans.push(request); throw new Error("a missing reference must not reach planning"); } }), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await attach([pdf("first.pdf", "%PDF first")]);
  expect(dialog.disabled("Next")).toBe(true);
  expect(dialog.text()).toContain("Add a reference spreadsheet first.");
  expect(dialog.text()).not.toContain("malformed");
  await h.chooseReference('Action History.xlsx', 'Action History');
  expect(dialog.disabled("Next")).toBe(false);
  expect(dialog.text()).not.toContain("Add a reference spreadsheet first.");
  await dialog.press("Next");
  expect(dialog.text()).toContain("Reference spreadsheet");
  expect(dialog.text()).toContain("Action History.xlsx");
  expect(plans).toEqual([]);
});

it("offers one References field whose Add spreadsheet fills the required reference first and holds Continue until it is chosen", async () => {
  const checkWorkflow = { ...workflow, workbookCheck: { id: "reference-check", keyFieldId: "eid" } } as RunStartWorkflow;
  const dialog = await h.openDialog(client({ uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
    artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }) }),
  { workflows: [checkWorkflow], panelWorkflowId: checkWorkflow.workflowId });
  await attach([pdf("first.pdf", "%PDF first")]);
  const field = document.querySelector('[role="region"][aria-label="References"]'); assert.ok(field, "the References field");
  expect(document.querySelectorAll('[role="region"][aria-label="References"]')).toHaveLength(1);
  expect(dialog.text()).not.toContain("Also check");
  expect(dialog.text()).not.toContain("Reference spreadsheets");
  expect(dialog.disabled("Next")).toBe(true);
  expect(dialog.text()).toContain("Add a reference spreadsheet first.");
});

it("keeps the accepted selection and refuses invalid PDFs before planning or uploading them", async () => {
  let uploads = 0;
  const dialog = await h.openDialog(client({ uploadOcrSource: async request => {
    uploads += 1;
    return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
  } }), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await attach([pdf("accepted.pdf", "%PDF accepted")]);
  await attach([new File(["wrong"], "wrong.txt", { type: "text/plain" })]);
  expect(uploads).toBe(1); expect(dialog.text()).not.toContain("PDF selection refused"); expect(dialog.text()).toContain("Choose valid PDF files.");
  expect(dialog.text()).toContain("accepted.pdf"); expect(dialog.disabled("Next")).toBe(true);

  const valid = pdf("valid.pdf", "%PDF valid");
  await attach([valid, new File(["wrong"], "wrong.txt", { type: "text/plain" })]);
  expect(uploads).toBe(1);
  expect(dialog.text()).toContain("Choose valid PDF files.");
  expect(dialog.text()).toContain("accepted.pdf");
  expect(dialog.text()).not.toContain("valid.pdf");

  await attach([valid, pdf("empty.pdf", "")]);
  expect(uploads).toBe(1);
  expectFailureStrip(ERROR_CATALOG.OCR_SOURCE_REFUSED.text);
  expect(dialog.text()).toContain("accepted.pdf");
  expect(dialog.text()).not.toContain("valid.pdf");

  await dialog.press("Remove accepted.pdf");
  expect(dialog.text()).toContain("No PDFs selected"); expect(dialog.disabled("Next")).toBe(true);
});

function expectFailureStrip(full: string): void {
  const strip = document.querySelector<HTMLElement>('[role="alert"]');
  expect(strip).not.toBeNull();
  expect(strip?.querySelector("span")?.textContent).toBe(full);
  expect(strip?.querySelector("[title]")).toBeNull();
}

it("refuses the same PDF bytes under another filename without replacing the accepted draft", async () => {
  let calls = 0;
  const dialog = await h.openDialog(client({ uploadOcrSource: async request => {
    calls += 1;
    return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: `00000000-0000-4000-8000-${String(calls).padStart(12, "0")}`, mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
  } }), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await attach([pdf("original.pdf", "%PDF same content")]);
  await attach([pdf("renamed.pdf", "%PDF same content")]);
  expect(dialog.text()).not.toContain("PDF selection refused");
  expectFailureStrip(ERROR_CATALOG.OCR_SOURCE_REFUSED.text);
  expect(dialog.text()).toContain("original.pdf");
  expect(document.querySelector('[aria-label="Remove original.pdf"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Remove renamed.pdf"]')).toBeNull();
  expect(dialog.disabled("Next")).toBe(true);
});

it("retires an upload when the selected workflow changes and ignores its late response", async () => {
  type Upload = ReturnType<typeof OcrSourceUploadSchema.parse>;
  const held: { resolve?: (upload: Upload) => void; signal: AbortSignal | undefined } = { signal: undefined };
  const pending = new Promise<Upload>(resolve => { held.resolve = resolve; });
  const other = h.WORKFLOWS.find(candidate => candidate.inputRun.state === "present"); assert.ok(other);
  const dialog = await h.openDialog(client({ uploadOcrSource: (_request, signal) => { held.signal = signal; return pending; } }),
    { workflows: [workflow, other], panelWorkflowId: workflow.workflowId });
  const file = pdf("retired.pdf", "%PDF retired");
  await attach([file]);
  expect(dialog.text()).toContain("Reading PDFs");
  await dialog.press(other.label);
  expect(held.signal?.aborted).toBe(true);
  const resolve = held.resolve; assert.ok(resolve);
  await act(async () => resolve(OcrSourceUploadSchema.parse({ fileName: file.name, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
    artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: file.size, sha256: createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex") } })));
  expect(dialog.text()).not.toContain(file.name);
  expect(document.querySelector('[aria-label="Selected PDFs"]')).toBeNull();
  expect(document.querySelector("textarea")).not.toBeNull();
});

it("says a draft was kept only when it reopens on the workflow it was typed in", async () => {
  const other = h.WORKFLOWS.find(candidate => candidate.inputRun.state === "present" && candidate.workflowId !== workflow.workflowId); assert.ok(other);
  const text = h.WORKFLOWS.find(candidate => candidate.inputRun.state === "present" && candidate.uploadRun === undefined); assert.ok(text);
  const next = other.workflowId === text.workflowId ? workflow : other;
  const dialog = await h.openDialog(client({}), { workflows: [text, next], panelWorkflowId: text.workflowId });
  const reopen = async (panelWorkflowId: string) => {
    await dialog.press("Close"); await dialog.rerender({ open: false }); await dialog.rerender({ open: true, panelWorkflowId });
  };
  await dialog.type("10812345");
  await reopen(text.workflowId);
  expect(dialog.text()).toContain("Draft kept");
  await reopen(next.workflowId);
  expect(dialog.text()).not.toContain("Draft kept");
});

it("keeps what was typed after picking a workflow in the list, and says so on reopening on it", async () => {
  const other = h.WORKFLOWS.find(candidate => candidate.inputRun.state === "present" && candidate.workflowId !== workflow.workflowId); assert.ok(other);
  const text = h.WORKFLOWS.find(candidate => candidate.inputRun.state === "present" && candidate.uploadRun === undefined); assert.ok(text);
  const first = other.workflowId === text.workflowId ? workflow : other;
  const dialog = await h.openDialog(client({}), { workflows: [first, text], panelWorkflowId: first.workflowId });
  await dialog.press(text.label);
  await dialog.type("10812345");
  await dialog.press("Close"); await dialog.rerender({ open: false }); await dialog.rerender({ open: true, panelWorkflowId: text.workflowId });
  expect(dialog.text()).toContain("Draft kept");
  expect(document.querySelector("textarea")?.value).toBe("10812345");
});

it("plans one Emergency Contact run per uploaded PDF", async () => {
  const contact = compileWorkflow(emergencyContactWorkflow).descriptor, uploads: string[] = [], plans: unknown[] = [];
  const served = client({
    uploadOcrSource: async request => {
      uploads.push(request.fileName);
      return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
        artifact: { id: `00000000-0000-4000-8000-${String(uploads.length).padStart(12, "0")}`, mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
    }, submitStartPlan: async request => { plans.push(request); const plan = h.planResponse("5a000000-0000-4000-8000-000000000002");
      return { ...plan, dryRun: true, workflowId: contact.id, planned: ["first.pdf", "second.pdf"].map(title => ({ ...plan.planned[0], title,
        workbookReferences: [{ libraryId: reference.libraryId, version: reference.version, worksheets: [{ sheetId: "history", name: "Action History" }], type: reference.type }] })) }; } }, [...contact.requiredWorkbookFields], contact);
  const flow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: contact.id, label: contact.label, version: contact.version, steps: projectStartSteps(contact),
    inputRun: { state: "absent", reason: "PDF input" }, uploadRun: contact.surfaces.uploadRun && { ...contact.surfaces.uploadRun, supportsDryRun: true }, requiredWorkbookFields: contact.requiredWorkbookFields, workbookReference: contact.workbookReference };
  const dialog = await h.openDialog(served, { workflows: [flow], panelWorkflowId: flow.workflowId });
  await attach([pdf("first.pdf", "%PDF first"), pdf("second.pdf", "%PDF second")]);
  await h.chooseReference('Action History.xlsx', 'Action History');
  await dialog.press("Next");
  const dryRun = [...document.querySelectorAll<HTMLElement>('[role="checkbox"], [role="switch"]')].find(node => node.closest("label")?.textContent?.startsWith("Dry run"));
  assert.ok(dryRun); await act(async () => dryRun.click());
  const picks = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"][name^="File to OnBase-"]')];
  expect(picks.map(radio => [radio.value, radio.checked])).toEqual([["file", false], ["skip", false]]);
  expect(picks[0]?.closest(".ds-run-row")?.textContent).toContain("File to OnBase");
  expect(dialog.disabled("Start dry run")).toBe(true);
  expect(dialog.text()).toContain("Pick File to OnBase.");
  expect(plans).toHaveLength(0);
  const skip = picks[1]; assert.ok(skip); await act(async () => skip.click());
  expect(dialog.disabled("Start dry run")).toBe(false);
  await dialog.press("Start dry run");
  const request = StartPlanRequestSchema.parse(plans[0]);
  expect(request.dryRun).toBe(true);
  expect(request.submissions).toHaveLength(2);
  expect(request.submissions.map(submission => EmergencyContactInputSchema.parse(submission).fileName)).toEqual(uploads);
  expect(request.submissions.map(submission => EmergencyContactInputSchema.parse(submission).onbaseFiling)).toEqual(["skip", "skip"]);
  expect(dialog.text()).toContain("File to OnBase");
  expect(dialog.text()).toContain("Do not file");
});

async function contactDialog(plans: unknown[], options: { withoutOcrFields?: boolean; ocrUnavailable?: boolean } = {}) {
  const contact = compileWorkflow(emergencyContactWorkflow).descriptor;
  const uploadRun = contact.surfaces.uploadRun; assert.ok(uploadRun);
  const served = client({
    ...(options.ocrUnavailable === true ? { checkChatGptAccount: async (_signal, check) => {
      assert.equal(check?.fresh, true);
      return FIXTURE_CHATGPT_OCR_SIGNED_OUT;
    } } : {}),
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
    submitStartPlan: async request => { plans.push(request); const plan = h.planResponse("5a000000-0000-4000-8000-000000000002");
      return { ...plan, workflowId: contact.id, planned: plan.planned.map(entry => ({ ...entry, workbookReferences: [{ libraryId: reference.libraryId, version: reference.version, worksheets: [{ sheetId: "history", name: "Action History" }], type: reference.type }] })) }; } }, [...contact.requiredWorkbookFields], contact);
  const flow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: contact.id, label: contact.label, version: contact.version, steps: projectStartSteps(contact),
    inputRun: { state: "absent", reason: "PDF input" },
    uploadRun: options.withoutOcrFields ? { ...uploadRun, fields: uploadRun.fields.filter(field => field.kind !== "boolean") } : uploadRun,
    requiredWorkbookFields: contact.requiredWorkbookFields, workbookReference: contact.workbookReference };
  const dialog = await h.openDialog(served, { workflows: [flow], panelWorkflowId: flow.workflowId });
  await attach([pdf("first.pdf", "%PDF first")]);
  await h.chooseReference("Action History.xlsx", "Action History");
  await dialog.press("Next");
  const skip = document.querySelector<HTMLInputElement>('input[type="radio"][name^="File to OnBase-"][value="skip"]'); assert.ok(skip);
  await act(async () => skip.click());
  return dialog;
}
const ocrSwitch = () => [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Extract with OCR"));

it("shows unavailable OCR in Checks and keeps manual entry available", async () => {
  const plans: unknown[] = [];
  const dialog = await contactDialog(plans, { ocrUnavailable: true });
  expect(dialog.text()).toContain(ERROR_CATALOG.PROVIDER_UNAVAILABLE.text);
  expect(dialog.disabled("Start run")).toBe(true);
  expect(plans).toHaveLength(0);
  const control = ocrSwitch(); assert.ok(control);
  await act(async () => control.click()); await h.settle();
  expect(dialog.text()).not.toContain(ERROR_CATALOG.PROVIDER_UNAVAILABLE.text);
  expect(dialog.disabled("Start run")).toBe(false);
});

it("offers Extract with OCR on by default as a switch row, and the footer says OCR on", async () => {
  const dialog = await contactDialog([]);
  const control = ocrSwitch(); assert.ok(control);
  expect((control as HTMLInputElement).checked).toBe(true);
  const row = control.closest(".ds-run-row")?.textContent ?? "";
  expect(row).toContain("Extract with OCR");
  expect(row).toContain("Turn off to enter records manually in OCR review.");
  expect(dialog.text()).toContain("· OCR on");
});

it("turning the switch off changes the footer and the start request carries extractWithOcr false", async () => {
  const plans: unknown[] = [];
  const dialog = await contactDialog(plans);
  const control = ocrSwitch(); assert.ok(control);
  await act(async () => control.click()); await h.settle();
  expect((ocrSwitch() as HTMLInputElement).checked).toBe(false);
  expect(dialog.text()).toContain("· OCR off");
  expect(dialog.text()).not.toContain("· OCR on");
  await dialog.press("Start run");
  expect(EmergencyContactInputSchema.parse(StartPlanRequestSchema.parse(plans[0]).submissions[0]).extractWithOcr).toBe(false);
});

it("sends extractWithOcr true when the switch is left on", async () => {
  const plans: unknown[] = [];
  const dialog = await contactDialog(plans);
  await dialog.press("Start run");
  expect(EmergencyContactInputSchema.parse(StartPlanRequestSchema.parse(plans[0]).submissions[0]).extractWithOcr).toBe(true);
});

it("shows no OCR switch for a PDF workflow that does not declare the field", async () => {
  await contactDialog([], { withoutOcrFields: true });
  expect(ocrSwitch()).toBeUndefined();
});

it("shows a plain upload failure in the notice slot with one Retry that sends the same file again", async () => {
  let calls = 0;
  const dialog = await h.openDialog(client({ uploadOcrSource: async request => {
    calls += 1;
    if (calls === 1) throw new DashboardClientError({ kind: "http", message: "ENOSPC: no space left on device, write '/var/relay/tmp/ocr/6f1c.pdf'", status: 500 });
    return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
  } }), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await attach([pdf("report.pdf", "%PDF report")]);
  expectFailureStrip("Could not upload the PDF");
  for (const raw of ["ENOSPC", "/var/relay", "PDF selection refused"]) expect(dialog.text()).not.toContain(raw);
  await dialog.press("Retry");
  expect(calls).toBe(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(dialog.text()).toContain("report.pdf");
});

it("reads dropped PDFs and ignores a drop while it is still reading", async () => {
  const uploads: string[] = [];
  await h.openDialog(client({ uploadOcrSource: async request => { uploads.push(request.fileName); return new Promise<never>(() => undefined); } }),
    { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  const drop = async (file: File) => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]'); assert.ok(input?.parentElement);
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
    await act(async () => { input.parentElement?.dispatchEvent(event); });
    await h.settle();
    return event;
  };
  expect((await drop(pdf("first.pdf", "%PDF first"))).defaultPrevented).toBe(true);
  expect(uploads).toEqual(["first.pdf"]);
  expect((await drop(pdf("second.pdf", "%PDF second"))).defaultPrevented).toBe(true);
  expect(uploads).toEqual(["first.pdf"]);
});

it("lists five PDFs of a large pick until the rest are asked for", async () => {
  const dialog = await h.openDialog(client({
    uploadOcrSource: async request => {
      const sha256 = createHash("sha256").update(request.bytes).digest("hex");
      return OcrSourceUploadSchema.parse({
        fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-03T00:00:00.000Z",
        artifact: { id: `${sha256.slice(0, 8)}-0000-4000-8000-000000000001`, mediaType: "application/pdf", bytes: request.bytes.length, sha256 },
      });
    },
  }), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  const listed = () => document.querySelectorAll('button[aria-label^="Remove file-"]').length;
  await attach(Array.from({ length: 7 }, (_, index) => pdf(`file-${index}.pdf`, `%PDF ${index}`)));
  await act(async () => vi.waitFor(() => expect(dialog.text()).toContain("7 PDFs selected")));
  expect(listed()).toBe(5);
  await dialog.press("Show 2 more");
  expect(listed()).toBe(7);
});

function BoundAccess({ access, children }: { access: DashboardAccess; children: ReactNode }) {
  const binding = useDashboardCommandBinding();
  assert.ok(binding);
  const bound = useMemo(() => ({ ...binding, scope: Object.freeze({ ...binding.scope,
    ...(access === "installed" ? {} : { readOnlyReason: READ_ONLY_REASONS[access] }) }) }), [binding, access]);
  return createElement(DashboardCommandBindingProvider, { binding: bound, children });
}

type AccessSource = "environment" | "command binding";
async function openWithAccess(source: AccessSource, opened: DashboardAccess, uploadOcrSource: DashboardClient["uploadOcrSource"]) {
  let access = opened;
  const from = (owner: AccessSource) => owner === source ? access : "installed";
  const dialog = await h.openDialog(client({ uploadOcrSource }), { workflows: [workflow], panelWorkflowId: workflow.workflowId,
    bind: child => createElement(BoundAccess, { access: from("command binding"), children: child }) }, undefined,
  child => createElement(DashboardAccessContext.Provider, { value: from("environment") }, child));
  return { dialog, change: (next: DashboardAccess) => {
    access = next;
    return dialog.rerender({});
  } };
}
function readablePdf(name: string, read: () => Promise<ArrayBuffer>) {
  return Object.defineProperty(new File(["%PDF"], name, { type: "application/pdf" }), "arrayBuffer", { value: read });
}
const addPdfs = () => h.buttons().find(button => button.textContent === "Add PDFs");
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent);
const timesShown = (sentence: string) => (document.body.textContent ?? "").split(sentence).length - 1;
function expectSampleInput(): void {
  expect(timesShown("Sample dashboard is read-only.")).toBe(1);
  for (const absent of ["Drop PDFs here", "Reading PDFs", "Could not upload"]) expect(timesShown(absent)).toBe(0);
  expect(alerts()).toEqual([]);
  expect(h.buttons().some(button => h.buttonName(button) === "Retry")).toBe(false);
  expect(addPdfs()?.disabled).toBe(true);
  expect(addPdfs()?.getAttribute("aria-description")).toBe("Sample dashboard is read-only.");
  expect(document.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
}

it.each(["environment", "command binding"] as const)("reads and uploads no PDF while the %s is a read-only sample", async source => {
  const upload = vi.fn(runDialogUpload);
  const { dialog, change } = await openWithAccess(source, "sample", upload);
  expectSampleInput();
  const read = vi.fn(async () => new ArrayBuffer(4));
  const late = readablePdf("late.pdf", read);
  await attach([late]);
  const files = vi.fn(() => [late]);
  const transfer = Object.defineProperty({ dropEffect: "copy" }, "files", { get: files });
  const target = document.querySelector('input[type="file"]')?.parentElement;
  for (const type of ["dragover", "drop"]) {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: transfer });
    await act(async () => { target?.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  }
  await h.settle();
  expect(transfer.dropEffect).toBe("none");
  expect([files.mock.calls, read.mock.calls, upload.mock.calls]).toEqual([[], [], []]);
  expectSampleInput();
  await h.chooseReference("Action History.xlsx", "Action History");
  expect(dialog.text()).toContain("Action History.xlsx");
  await change("installed");
  expect(dialog.text()).toContain("Drop PDFs here");
  expect(addPdfs()?.hasAttribute("aria-description")).toBe(false);
  await attach([late]);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(dialog.text()).toContain("1 PDF selected");
});

it.each(["environment", "command binding"] as const)("drops Retry, a file read and an upload when the %s becomes a sample", async source => {
  const upload = vi.fn(runDialogUpload);
  const { dialog, change } = await openWithAccess(source, "installed", upload);
  const recover = async (uploads: number) => {
    await change("installed");
    expect(alerts()).toEqual([]);
    expect(dialog.text()).toContain("No PDFs selected");
    expect(upload).toHaveBeenCalledTimes(uploads);
  };
  const file = pdf("report.pdf", "%PDF report");
  upload.mockRejectedValueOnce(new DashboardClientError({ kind: "network", message: "offline", retryable: true }));
  await attach([file]);
  expectFailureStrip("Could not upload the PDF");
  await change("sample");
  expectSampleInput();
  await recover(1);

  const reading = Promise.withResolvers<ArrayBuffer>();
  await attach([readablePdf("slow.pdf", () => reading.promise)]);
  expect(dialog.text()).toContain("Reading PDFs");
  await change("sample");
  expectSampleInput();
  await act(async () => reading.resolve(new ArrayBuffer(4)));
  await recover(1);

  const sending = Promise.withResolvers<Awaited<ReturnType<typeof runDialogUpload>>>();
  upload.mockReturnValueOnce(sending.promise);
  await attach([file]);
  await change("sample");
  expectSampleInput();
  expect(upload.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
  const bytes = new Uint8Array(await file.arrayBuffer());
  await act(async () => sending.resolve(await runDialogUpload({ fileName: file.name, bytes })));
  await recover(2);
  await attach([file]);
  expect(dialog.text()).toContain("1 PDF selected");
});

it("keeps chosen PDFs removable and each access reason in its own place", async () => {
  const { dialog, change } = await openWithAccess("environment", "installed", runDialogUpload);
  await attach([pdf("kept.pdf", "%PDF kept")]);
  await change("sample");
  expectSampleInput();
  for (const [access, shown] of [["loading", []], ["unavailable", ["Dashboard environment is unavailable."]]] as const) {
    await change(access);
    expect(alerts()).toEqual(shown);
    expect(timesShown(READ_ONLY_REASONS[access])).toBe(shown.length);
    expect(timesShown("Sample dashboard is read-only.")).toBe(0);
    expect(addPdfs()?.disabled).toBe(true);
    expect(addPdfs()?.getAttribute("aria-description")).toBe(READ_ONLY_REASONS[access]);
    expect(dialog.text()).toContain("1 PDF selected");
  }
  await dialog.press("Remove kept.pdf");
  expect(dialog.text()).toContain("No PDFs selected");
  expect(timesShown("Drop PDFs here")).toBe(0);
});
