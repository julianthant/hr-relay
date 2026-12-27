import { bindRunWorkbookReference, parseCurrentRunWorkbookReference, parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../rules/spreadsheets/workbook-size.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { createWorkbookReferenceCapture } from "../../workbooks/workbook-library-service.js";
import { reject } from "./command-refusal.js";
import type { PlannedRun, StartPlanRecord } from "../../../models/run/start-plan.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrCanonicalValue } from "../../../models/workflows/standalone-ocr/input.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

type StartRequest = Extract<CommandRequest, { family: "start" }>;

type Capture = ReturnType<typeof createWorkbookReferenceCapture>;
type Bound = NonNullable<StartPlanRecord["planned"][number]["workbookReferences"]>[number];

function assertCurrentBinding(bound: Bound, request: ReturnType<typeof parseRunWorkbookReference>["request"], snapshot: ReturnType<Capture>) {
  if (canonicalJsonStringify(bindRunWorkbookReference(request, snapshot)) !== canonicalJsonStringify(bound))
    throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
}

function refreshSource(descriptor: AnyWorkflowDescriptor, bound: Bound, captureReference: Capture) {
  const requirement = descriptor.workbookReference, check = descriptor.workbookCheck;
  const reference = parseCurrentRunWorkbookReference(bound);
  const worksheet = reference?.snapshot.worksheets[0];
  if (reference === undefined || worksheet === undefined) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const snapshot = reference.snapshot;
  if (check !== undefined && reference.request.typeId === check.id) {
    if ("mode" in reference.request) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    const recaptured = captureReference({ kind: "selected-source", typeId: check.id, keyFieldId: check.keyFieldId,
      fields: [check.keyFieldId], writableFields: [], mode: "keys", keys: reference.request.keys, libraryId: snapshot.libraryId,
      sheetId: worksheet.sheetId, expectedVersion: snapshot.version,
      ...(reference.request.selectedRow === undefined ? {} : { selectedRow: reference.request.selectedRow }) });
    assertCurrentBinding(bound, reference.request, recaptured);
    return undefined;
  }
  if (requirement === undefined || reference.request.typeId !== requirement.id) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const refreshed = captureReference({
    kind: "selected-source", typeId: requirement.id, keyFieldId: requirement.keyFieldId,
    fields: descriptor.requiredWorkbookFields, writableFields: requirement.writableFields,
    ...(requirement.optionalFields === undefined ? {} : { optionalFields: requirement.optionalFields }),
    mode: requirement.mode, keys: "mode" in reference.request ? [] : reference.request.keys,
    libraryId: snapshot.libraryId, sheetId: worksheet.sheetId,
    expectedVersion: snapshot.version,
    ...("selectedRow" in reference.request && reference.request.selectedRow !== undefined
      ? { selectedRow: reference.request.selectedRow } : {}),
  });
  assertCurrentBinding(bound, reference.request, refreshed);
  return { libraryId: snapshot.libraryId, sheetId: worksheet.sheetId };
}

function invalidSelection(descriptor: AnyWorkflowDescriptor, planned: PlannedRun, captured: readonly Bound[]) {
  const check = descriptor.workbookCheck;
  const standalone = descriptor.canonicalInput === StandaloneOcrCanonicalInput
    ? StandaloneOcrCanonicalValue.parse(planned.input.value) : undefined;
  const checkCount = check === undefined ? 0 : captured.filter(bound => parseRunWorkbookReference(bound).request.typeId === check.id).length;
  if (standalone?.rosterMode === "none") {
    return captured.length !== 0 || standalone.roster !== null || standalone.rosterChoice !== "not-required";
  }
  const requiredCount = captured.length - checkCount;
  return descriptor.workbookReference === undefined ? requiredCount !== 0 : requiredCount < 1 || requiredCount > MAX_SELECTED_WORKBOOK_SOURCES;
}

function entrySources(descriptor: AnyWorkflowDescriptor, request: StartRequest, planned: PlannedRun, captureReference: Capture) {
  const captured = planned.workbookReferences ?? [];
  const sources: { libraryId: string; sheetId: string }[] = [];
  if (invalidSelection(descriptor, planned, captured)) {
    reject(request, "replan-required", "Workbook source selection changed; review a fresh plan before starting");
  }
  for (const bound of captured) {
    try {
      const source = refreshSource(descriptor, bound, captureReference);
      if (source === undefined) continue;
      sources.push(source);
      if (new Set(sources.map(source => JSON.stringify([source.libraryId, source.sheetId]))).size !== sources.length) {
        reject(request, "replan-required", "Workbook source selection changed; review a fresh plan before starting");
      }
    } catch (error) {
      if (!(error instanceof WorkbookLibraryError)) throw error;
      reject(request, "replan-required", "Workbook source changed after planning; review a fresh plan before starting");
    }
  }
  return sources;
}

export function selectedWorkbooks(repositories: AuthorityRepositories, request: StartRequest, descriptor: AnyWorkflowDescriptor, plan: StartPlanRecord) {
  const captureReference = createWorkbookReferenceCapture(repositories.workbooks);
  let selectedSources: { libraryId: string; sheetId: string }[] | undefined;
  for (const planned of plan.planned) {
    const sources = entrySources(descriptor, request, planned, captureReference);
    if (selectedSources !== undefined && canonicalJsonStringify(sources) !== canonicalJsonStringify(selectedSources)) {
      reject(request, "replan-required", "Workbook source selection differs between planned entries; review a fresh plan before starting");
    }
    selectedSources = sources;
  }
  return selectedSources;
}
