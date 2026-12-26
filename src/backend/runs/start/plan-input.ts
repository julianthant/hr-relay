import { StandaloneOcrCanonicalInput, StandaloneOcrInput } from "../../../models/workflows/standalone-ocr/input.js";
import type { WorkbookActiveSelectionSchema } from "../../../models/dashboard/workbook-library.js";
import type { admitProtectedInput } from "./protected-input.js";
import { errorText } from "../lifecycle/support.js";
import type { workflowPlanning } from "../../../workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { IsoInstantSchema } from "../../../rules/identity/ids.js";
import type { StartRefusal } from "../../../models/run/start-plan.js";
import { bindRunWorkbookReference, type WorkbookReferenceLookup } from "../../../models/dashboard/workbooks.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../rules/spreadsheets/workbook-size.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { z } from "zod";
import type { workbookInputBinding } from "../workbooks.js";

import type { StartPlannerDeps, StartPlanRequest } from "./plan.js";

type Capture = ReturnType<NonNullable<StartPlannerDeps["workbooks"]>["createReferenceCapture"]>;
type Selection = z.infer<typeof WorkbookActiveSelectionSchema>;
type Planning = ReturnType<typeof workflowPlanning>;
type Refuse = (code: StartRefusal["code"], message: string) => void;

function captureOnce(captureReference: Capture) {
  const capturedSources = new Set<string>();
  const capture = (sheetId: string, request: unknown) => {
    const snapshot = captureReference(request);
    const identity = JSON.stringify([snapshot.libraryId, snapshot.version, sheetId]);
    if (capturedSources.has(identity)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    capturedSources.add(identity);
    return snapshot;
  };
  return capture;
}

function requiredSource(selection: Selection, capture: ReturnType<typeof captureOnce>,
  { descriptor, planning, parsed, lookups }: SourceInput) {
  const requirement = planning.workbookReference;
  const lookup = lookups[0];
  if (lookup === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  if (selection.selectedRow !== undefined) validateRow(descriptor, parsed, lookup, requirement);
  if (requirement === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const snapshot = capture(selection.sheetId, { kind: "selected-source", typeId: requirement.id,
    keyFieldId: requirement.keyFieldId, fields: planning.requiredWorkbookFields,
    writableFields: requirement.writableFields,
    ...(requirement.optionalFields === undefined ? {} : { optionalFields: requirement.optionalFields }),
    mode: requirement.mode, keys: "mode" in lookup ? [] : lookup.keys,
    libraryId: selection.libraryId, sheetId: selection.sheetId,
    expectedVersion: selection.expectedVersion,
    ...(selection.selectedRow === undefined ? {} : { selectedRow: selection.selectedRow }) });
  return bindRunWorkbookReference({ ...lookup, fields: snapshot.type.fields, libraryId: selection.libraryId, sheetId: selection.sheetId,
    expectedVersion: selection.expectedVersion, ...(selection.selectedRow === undefined ? {} : { selectedRow: selection.selectedRow }) }, snapshot);
}

function validateRow(descriptor: AnyWorkflowDescriptor, parsed: unknown, lookup: WorkbookReferenceLookup,
  requirement: Planning["workbookReference"]) {
  const capability = descriptor.surfaces.inputRun?.workbookRows;
  const fields = z.record(z.string(), z.unknown()).safeParse(parsed).data;
  const inputKey = z.string().safeParse(capability === undefined || fields === undefined ? undefined : fields[capability.inputField]).data;
  if (capability === undefined || requirement === undefined || capability.typeId !== requirement.id
    || "mode" in lookup || inputKey === undefined || !lookup.keys.includes(inputKey)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
}

type SourceInput = {
  planning: Planning; descriptor: AnyWorkflowDescriptor; parsed: unknown; lookups: readonly WorkbookReferenceLookup[];
};

function checkRowKey(input: SourceInput, typeId: string): string {
  const capability = input.descriptor.surfaces.inputRun?.workbookRows;
  const parsed = z.record(z.string(), z.unknown()).safeParse(input.parsed).data;
  const key = capability?.typeId === typeId && parsed !== undefined ? z.string().safeParse(parsed[capability.inputField]).data : undefined;
  if (key === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return key;
}

function checkSource(selection: Selection, capture: ReturnType<typeof captureOnce>, input: SourceInput) {
  const check = input.planning.workbookCheck;
  if (check === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const fields = [check.keyFieldId];
  const selectedRow = selection.selectedRow;
  const keys = selectedRow === undefined ? [] : [checkRowKey(input, check.id)];
  const request = { typeId: check.id, keys, fields, libraryId: selection.libraryId,
    sheetId: selection.sheetId, expectedVersion: selection.expectedVersion, ...(selectedRow === undefined ? {} : { selectedRow }) };
  const snapshot = capture(selection.sheetId, { ...request, kind: "selected-source", keyFieldId: check.keyFieldId,
    writableFields: [], mode: "keys" });
  if (selectedRow !== undefined && (snapshot.rows[0]?.state !== "matched" || snapshot.rows[0].matches[0]?.values[check.keyFieldId] !== keys[0])) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return bindRunWorkbookReference(request, snapshot);
}

function captureSources(input: SourceInput, captureReference: Capture,
  requiredPicks: Selection[], checkPicks: Selection[]) {
  const capture = captureOnce(captureReference);
  const required = requiredPicks.map(selection => requiredSource(selection, capture, input));
  const checkReferences = checkPicks.map(selection => checkSource(selection, capture, input));
  return { workbookReferences: required.length === 0 ? undefined : required, checkReferences };
}

function selectSources(input: SourceInput, references: Selection[], captureReference: Capture | undefined, refuse: Refuse) {
  const { planning, lookups } = input;
  const requirement = planning.workbookReference, check = planning.workbookCheck;
  const checkPicks = references.filter(selection => check !== undefined && selection.typeId === check.id);
  const requiredPicks = references.filter(selection => !checkPicks.includes(selection));
  if (lookups.length !== (requirement === undefined ? 0 : 1)
    || lookups.some(lookup => lookup.typeId !== requirement?.id)) {
    refuse("capability-unavailable", ERROR_CATALOG.WORKBOOK_INVALID.text); return;
  }
  if (requirement !== undefined && requiredPicks.length === 0) {
    refuse("capability-unavailable", ERROR_CATALOG.WORKBOOK_REFERENCE_MISSING.text); return;
  }
  if ((requirement === undefined ? requiredPicks.length !== 0 : requiredPicks.length > MAX_SELECTED_WORKBOOK_SOURCES)
    || requiredPicks.some(selection => selection.typeId !== undefined && selection.typeId !== requirement?.id)
    || checkPicks.filter(selection => selection.selectedRow !== undefined).length > 1) {
    refuse("capability-unavailable", ERROR_CATALOG.WORKBOOK_INVALID.text); return;
  }
  if (references.length === 0) return { workbookReferences: undefined, checkReferences: [] };
  if (captureReference === undefined) {
    refuse("capability-unavailable", ERROR_CATALOG.WORKBOOK_PROVIDER_UNAVAILABLE.text);
    return;
  }
  try {
    return captureSources(input, captureReference, requiredPicks, checkPicks);
  } catch (error) {
    if (!(error instanceof WorkbookLibraryError)) throw error;
    refuse("capability-unavailable", error.message);
    return;
  }
}

function selectStandaloneOcrSources(input: SourceInput, references: Selection[], captureReference: Capture | undefined, refuse: Refuse) {
  const { rosterMode } = StandaloneOcrInput.parse(input.parsed);
  if (rosterMode === "none" && references.length === 0) return { workbookReferences: undefined, checkReferences: [] };
  const first = references[0];
  if (rosterMode === "none" || references.some(({ libraryId, expectedVersion }) =>
    libraryId !== first?.libraryId || expectedVersion !== first?.expectedVersion)) {
    refuse("capability-unavailable", ERROR_CATALOG.WORKBOOK_INVALID.text);
    return;
  }
  return selectSources(input, references, captureReference, refuse);
}

type InputContext = {
  request: StartPlanRequest; planning: Planning; now: z.infer<typeof IsoInstantSchema>; canonicalSchemaHash: string;
  inputBinding: ReturnType<typeof workbookInputBinding>; captureReference: Capture | undefined;
  selections: Selection[]; admittedSubmissions: ReturnType<typeof admitProtectedInput>; typedDates: { refusal: string } | { submissions: readonly JsonValue[] };
};

export function planInput(context: InputContext, index: number, rawInput: JsonValue, refuse: Refuse) {
  const { planning, now, canonicalSchemaHash, inputBinding, captureReference, selections, admittedSubmissions, typedDates } = context;
  const { descriptor, interruptedRun } = context.request;
  if (interruptedRun !== undefined) return {
    input: { ...interruptedRun.input.parsed, schemaHash: canonicalSchemaHash },
    workbookReferences: interruptedRun.input.workbookReferences ?? [],
  };
  if ("refusal" in typedDates) {
    refuse("input-invalid", typedDates.refusal);
    return;
  }
  let parsed: unknown;
  let canonicalInput: unknown;
  let lookups: readonly WorkbookReferenceLookup[];
  try {
    inputBinding?.assertSubmission(rawInput);
    const admitted = planning.parseInput(admittedSubmissions[index].admitted);
    parsed = admitted.input;
    lookups = admitted.lookups;
  } catch (error) {
    refuse("input-invalid", admittedSubmissions[index].bindings.length > 0 ? "workflow input is invalid" : errorText(error));
    return;
  }

  const references = selections.filter(selection => selection.entry === index + 1);
  const sources = descriptor.canonicalInput === StandaloneOcrCanonicalInput
    ? selectStandaloneOcrSources({ planning, descriptor, parsed, lookups }, references, captureReference, refuse)
    : selectSources({ planning, descriptor, parsed, lookups }, references, captureReference, refuse);
  if (sources === undefined) return;
  const { workbookReferences, checkReferences } = sources;
  try {
    canonicalInput = planning.parseCanonicalInput(inputBinding === undefined
      ? parsed : inputBinding.bind(parsed, workbookReferences, now));
  } catch (error) {
    refuse("input-invalid", admittedSubmissions[index].bindings.length > 0 ? "workflow input is invalid" : errorText(error));
    return;
  }

  return {
    input: { schemaHash: canonicalSchemaHash, value: canonicalInput,
      protectedBindings: admittedSubmissions[index].bindings },
    workbookReferences: [...workbookReferences ?? [], ...checkReferences],
  };
}
