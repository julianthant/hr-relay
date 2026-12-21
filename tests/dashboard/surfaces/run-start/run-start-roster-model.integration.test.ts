// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { StandaloneOcrInput } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { completedOcrFixture, descriptor, ROSTER_READS } from "../../../support/fixtures/dashboard/standalone-ocr-roster.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);
const flow: RunStartWorkflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
  steps: projectStartSteps(descriptor), inputRun: { state: "absent", reason: "PDF input" }, uploadRun: descriptor.surfaces.uploadRun,
  requiredWorkbookFields: descriptor.requiredWorkbookFields, workbookReference: descriptor.workbookReference };
const UNREAD_LIBRARY: Partial<DashboardClient> = {
  workbookCatalog: () => new Promise(() => undefined), workbookCompatibility: () => new Promise(() => undefined), workbookTypes: async () => [],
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

it.each(["missing", "failed"] as const)("retains the PDF and the explicit roster choice after a %s compatibility read", async failure => {
  const plans: unknown[] = [], commands: unknown[] = [];
  const dialog = await openWithPdf(plans, {
    ...ROSTER_READS, workbookCatalog: async () => [],
    workbookCompatibility: async () => {
      if (failure === "failed") throw new Error("Synthetic compatibility failure");
      return projectWorkbookCompatibility([], []);
    },
  }, commands);
  const fileInput = document.querySelector('input[type="file"]');
  expect(fileInput).not.toBeNull();
  expect(dialog.text()).toContain("form.pdf");
  expect(dialog.text()).toContain(failure === "missing" ? "Spreadsheets can't be checked." : "Couldn't load spreadsheets.");
  expect(dialog.disabled("Next")).toBe(true);
  const [saved, none] = radios("Roster");
  assert.ok(saved?.checked && none);
  none.focus();
  expect(document.activeElement).toBe(none);
  expect(await dialog.enter({ on: none })).toBe(false);
  expect(saved.checked).toBe(true);
  await act(async () => none.click());
  expect(none.checked).toBe(true);
  expect(document.activeElement).toBe(none);
  expect(dialog.disabled("Next")).toBe(false);
  await choose("Roster", "saved");
  expect(saved.checked).toBe(true);
  expect(dialog.disabled("Next")).toBe(true);
  expect(document.querySelector('input[type="file"]')).toBe(fileInput);
  expect(dialog.text()).toContain("form.pdf");
  expect([plans, commands]).toEqual([[], []]);
});

it("names Saved roster on final confirmation before planning", async () => {
  const plans: unknown[] = [];
  const dialog = await openWithPdf(plans);
  await h.chooseReference("Roster.xlsx", "People");
  await dialog.press("Next");
  await choose("Form", "oath");
  expect(dialog.text()).toContain("Saved roster");
  expect(dialog.text()).toContain("Roster.xlsx");
  expect(dialog.disabled("Start run")).toBe(false);
  expect(plans).toEqual([]);
});

it("keeps completed OCR Rerun attended across restored access, Settings and reopening", async () => {
  const plans: unknown[] = [], commands: unknown[] = [];
  const { source, snapshot } = completedOcrFixture("none");
  const warnings = vi.fn(async () => { throw new Error("Unexpected warning request"); });
  let access: "installed" | "unavailable" = "installed";
  const dialog = await h.openDialog({ ...served(plans, ROSTER_READS, commands), previewRerunWarnings: warnings,
    rerunValues: async () => ({ state: "available", snapshot }) },
    { workflows: [flow], panelWorkflowId: flow.workflowId, rerunSource: source, rerunInOneClick: true },
    undefined, child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await h.settle();
  expect(dialog.stage()).toBe("Steps");
  await dialog.press("Next");
  expect(dialog.disabled("Start run")).toBe(false);
  access = "unavailable";
  await dialog.rerender({});
  expect(dialog.disabled("Start run")).toBe(true);
  access = "installed";
  await dialog.rerender({});
  expect(dialog.disabled("Start run")).toBe(false);
  await dialog.rerender({ hidden: true });
  await dialog.rerender({ hidden: false });
  expect(dialog.disabled("Start run")).toBe(false);
  expect(dialog.text()).toContain("No roster");
  await dialog.rerender({ open: false });
  await dialog.rerender({ open: true });
  expect(dialog.stage()).toBe("Steps");
  expect([warnings.mock.calls, plans, commands]).toEqual([[], [], []]);
});

it.each(["saved", "none"] as const)("shows the retained %s choice for interrupted OCR Rerun", async mode => {
  const { source, snapshot } = completedOcrFixture(mode);
  const plans: unknown[] = [];
  const dialog = await h.openDialog({ ...served(plans), rerunValues: async () => ({
    state: "available", snapshot: { ...snapshot, source: { ...snapshot.source, outcome: "interrupted" }, retainedSteps: [] },
  }) }, { workflows: [flow], panelWorkflowId: flow.workflowId, rerunSource: source });
  await h.settle();
  await dialog.press("Next");
  expect(dialog.stage()).toBe("Start");
  expect(dialog.text()).toContain(mode === "saved" ? "Saved roster" : "No roster");
  expect(dialog.disabled("Start run")).toBe(false);
  expect(plans).toEqual([]);
});
