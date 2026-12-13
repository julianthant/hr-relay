import { open } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { z } from "zod";
import type { StartPlanIngress } from "../../../../models/dashboard/start-plan.js";
import { isOrdinaryPersonLookupCanary, TestDataLocalConfigError } from "../../../../models/config/test-data.js";
import { EmergencyContactInputSchema } from "../../../../models/workflows/emergency-contact/input.js";
import { I9CheckStartInput, I9_CHECK_REFERENCE } from "../../../../models/workflows/i9-check/start.js";
import { REFERENCE_CHECK_ID } from "../../../../models/processing/workbooks/reference-fields.js";
import { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { ProtectedInputBindingSchema } from "../../../../models/write-safety/protected-input.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { cellText } from "../../../../rules/spreadsheets/cell-text.js";
import { importWorkbook } from "../../../../rules/spreadsheets/workbook-io.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../../rules/spreadsheets/workbook-size.js";
import { OCR_UPLOAD_MAX_BYTES, type OcrSourceService } from "../../../runs/commands/ocr-source-service.js";
import { RerunRefusedError } from "../../../runs/start/rerun.js";
import type { WorkbookLibraryService } from "../../../workbooks/workbook-library-service.js";
import { createTestDataInputSource, readTestDataShared, testDataLocalPath } from "../../registries/test-data.js";
import { resolvePersonLookupTestTarget, resolveWorkflowDryRunCanary, TestTargetRegistryDefectError } from "../../registries/test-target-registry.js";

function refuse(message: string): never {
  throw new RerunRefusedError("invalid-value", message);
}

async function readCanaryFile(path: string, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  const file = await open(path, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size < 1 || stats.size > limit) throw new Error("canary-file-size");
    const buffer = new Uint8Array(stats.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stats.size) throw new Error("canary-file-changed");
    return buffer.slice(0, offset);
  } finally {
    await file.close();
  }
}

const ContactChoices = EmergencyContactInputSchema.pick({ onbaseFiling: true, extractWithOcr: true });
const I9Choices = I9CheckStartInput.pick({ asOf: true, reviewerName: true });
const HireChoices = z.strictObject({ mode: OnboardingInput.shape.mode });
const DateChoices = z.strictObject({ effectiveDate: z.string().min(1) });

type CanaryDeps = Readonly<{
  repoRoot: string;
  workbooks: Pick<WorkbookLibraryService, "catalog" | "read">;
  ocr: Pick<OcrSourceService, "upload">;
  mintReadingId: () => string;
  assertCurrent: () => void;
}>;

type Canary = Extract<ReturnType<typeof resolveWorkflowDryRunCanary>, { kind: string }>;

function resolveSubject(deps: CanaryDeps, ingress: StartPlanIngress, label: string, localPath: string) {
  const registry = readTestDataShared(deps.repoRoot).subjects;
  let canary: ReturnType<typeof resolveWorkflowDryRunCanary>;
  try {
    if (isOrdinaryPersonLookupCanary(ingress)) {
      if (!z.strictObject({}).safeParse(ingress.submissions[0]).success || ingress.selectedStepKeys !== undefined
        || ingress.stepOmissions !== undefined || ingress.workbookReferences !== undefined || ingress.requestedInstance !== undefined) {
        return refuse("Release Person Lookup accepts only the fixed test subject.");
      }
      const lookup = resolvePersonLookupTestTarget(registry, label, createTestDataInputSource(localPath));
      if (lookup.state === "blocked") return refuse(lookup.reason);
      return { lookup: { ingress: { ...ingress, submissions: [JsonValueSchema.parse(lookup.canonicalInput)] }, bindings: lookup.protectedBindings } };
    }
    canary = resolveWorkflowDryRunCanary(registry, label, ingress.workflowId, createTestDataInputSource(localPath));
  } catch (error) {
    if (!(error instanceof TestDataLocalConfigError) && !(error instanceof TestTargetRegistryDefectError)) throw error;
    return refuse(error.message);
  }
  if (canary.state === "blocked") return refuse(canary.reason);
  return { canary };
}

function canaryFiles(deps: CanaryDeps, localPath: string, signal: AbortSignal, label: string) {
  const fileBytes = (path: string, limit: number) => readCanaryFile(resolve(dirname(localPath), path), limit, signal);
  const upload = async (path: string) => {
    try {
      const bytes = await fileBytes(path, OCR_UPLOAD_MAX_BYTES);
      signal.throwIfAborted();
      deps.assertCurrent();
      const { artifact } = await deps.ocr.upload({ actorId: "local-operator", bytes, fileName: `${label}.pdf`, mediaType: "application/pdf" });
      return { document: artifact, fileName: `${label}.pdf`, readingId: deps.mintReadingId(), reading: { kind: "subscription" } };
    } catch {
      signal.throwIfAborted();
      return refuse(`The PDF for ${label} could not be admitted.`);
    }
  };
  return { upload, fileBytes };
}

function canarySubmission(ingress: StartPlanIngress, canary: Canary) {
  const admitted = (submission: unknown, binding?: { inputPath: string; name: string }, workbookReferences = ingress.workbookReferences) => ({
    ingress: { ...ingress, submissions: [JsonValueSchema.parse(submission)], ...(workbookReferences === undefined ? {} : { workbookReferences }) },
    bindings: binding === undefined ? [] : [ProtectedInputBindingSchema.parse({ kind: "test-data-local", ...binding, sourceId: canary.sourceId })],
  });
  return admitted;
}

type Admission = {
  deps: CanaryDeps; ingress: StartPlanIngress; label: string; signal: AbortSignal;
  admitted: ReturnType<typeof canarySubmission>;
} & ReturnType<typeof canaryFiles>;

function rosterEmail(saved: ReturnType<CanaryDeps["workbooks"]["read"]>, sheetId: string, rowId: string) {
  const sheet = saved.workbook.sheets.find(candidate => candidate.id === sheetId);
  const row = sheet?.rows.slice(sheet.headerRow ?? 1).find(candidate => candidate.id === rowId);
  const emailColumns = sheet?.columnBindings?.flatMap(({ fieldId }, index) => fieldId === "email" ? [index] : []) ?? [];
  const email = emailColumns.length === 1 ? OnboardingInput.shape.email.safeParse(row?.cells[emailColumns[0]]?.value).data : undefined;
  return email;
}

function admitRoster({ deps, ingress, label, admitted }: Admission, canary: Extract<Canary, { kind: "saved-roster-row" }>) {
  const choices = ingress.submissions[0];
  const hire = HireChoices.parse(choices);
  const checks = ingress.workbookReferences ?? [];
  if (checks.some(reference => reference.typeId !== REFERENCE_CHECK_ID)) return refuse("The test subject selects its own saved roster row.");
  const { libraryId, expectedVersion, sheetId, rowId } = canary.startInput.rosterRow;
  try {
    const saved = deps.workbooks.read(libraryId);
    const email = rosterEmail(saved, sheetId, rowId);
    const version = deps.workbooks.catalog().find(entry => entry.libraryId === libraryId && !entry.state.removed)?.version;
    if (email !== undefined && version === expectedVersion && saved.version === expectedVersion) return admitted({ ...hire, email }, { inputPath: "email", name: "onboardingCanaryRosterRow" },
      [{ entry: 1, libraryId, sheetId, selectedRow: { sheetId, rowId }, expectedVersion }, ...checks]);
  } catch {
    return refuse(`The saved roster row for ${label} could not be admitted.`);
  }
  return refuse(`The saved roster row for ${label} could not be admitted.`);
}

async function admitPacket({ deps, ingress, label, admitted, signal, fileBytes, upload }: Admission, canary: Extract<Canary, { kind: "packet-and-action-history" }>) {
  const choices = ingress.submissions[0];
  const check = I9Choices.parse(choices);
  const references = ingress.workbookReferences ?? [];
  const primary = references.filter(reference => reference.typeId !== REFERENCE_CHECK_ID);
  if (primary.length === 0 || primary.length > MAX_SELECTED_WORKBOOK_SOURCES || primary.some(selected =>
    selected.entry !== 1 || (selected.typeId !== undefined && selected.typeId !== I9_CHECK_REFERENCE.typeId)))
    return refuse("Select the saved Action History worksheets for this test subject.");
  let verified: typeof references;
  try {
    const path = canary.startInput.referenceWorkbookPath;
    const bytes = await fileBytes(path, 20 * 1024 * 1024);
    const imported = await importWorkbook(`Action History${extname(path)}`, bytes.buffer);
    const cells = (rows: typeof imported.sheets[number]["rows"]) => rows.map(row => row.cells.map(cellText));
    verified = references.map(selected => {
      if (selected.typeId === REFERENCE_CHECK_ID) return selected;
      const saved = deps.workbooks.read(selected.libraryId);
      const sheet = saved.workbook.sheets.find(candidate => candidate.id === selected.sheetId);
      const original = imported.sheets.find(candidate => candidate.name === sheet?.name);
      if (saved.version !== selected.expectedVersion || sheet === undefined || original === undefined || JSON.stringify(cells(sheet.rows)) !== JSON.stringify(cells(original.rows)))
        return refuse(`The saved Action History sheet does not match the private source for ${label}.`);
      return selected;
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RerunRefusedError) throw error;
    return refuse(`The Action History source for ${label} could not be admitted.`);
  }
  const document = await upload(canary.startInput.documentPath);
  return admitted({ ...check, documents: [document] }, undefined, verified);
}

export function createCanaryStartAdmission(deps: CanaryDeps) {
  return async (ingress: StartPlanIngress, signal: AbortSignal) => {
    const label = ingress.testSubject;
    if (label === undefined) return refuse("A test subject is required.");
    const localPath = testDataLocalPath(deps.repoRoot);
    const resolved = resolveSubject(deps, ingress, label, localPath);
    if (resolved.lookup !== undefined) return resolved.lookup;
    const { canary } = resolved;
    const admitted = canarySubmission(ingress, canary);
    const files = canaryFiles(deps, localPath, signal, label);
    const context = { deps, ingress, label, admitted, signal, ...files };
    const choices = ingress.submissions[0];
    switch (canary.kind) {
      case "paypath-employee": {
        const date = DateChoices.parse(choices);
        return admitted({ ...date, ...canary.startInput }, { inputPath: "emplId", name: "workStudyCanaryEid" });
      }
      case "document-search-by-eid":
        return refuse(`Dry-run Start is unavailable for ${label}.`);
      case "saved-roster-row": return admitRoster(context, canary);
      case "scanned-form": {
        const contact = ContactChoices.parse(choices);
        const document = await files.upload(canary.startInput.documentPath);
        return admitted({ ...contact, ...document, roster: null });
      }
      case "packet-and-action-history": return admitPacket(context, canary);
    }
  };
}
