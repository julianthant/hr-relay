import { WorkbookActiveSelectionSchema } from "../../../models/dashboard/workbook-library.js";
import type { ProtectedInputBinding } from "../../../models/write-safety/protected-input.js";
import { admitProtectedInput, hasProtectedSubject, protectedSubjectDisplay, protectedSubjectMatchKey } from "./protected-input.js";
import { errorText } from "../lifecycle/support.js";
import type { ProtectedSecretSource } from "../../../models/config/secrets.js";
import type { SchemaBoundCanonicalValue } from "../../../models/validation/schema-bound-value.js";
import type { RerunPlan } from "../../../models/run/rerun.js";
import { workflowDryRunSupport, workflowPlanning, workflowProjections } from "../../../workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import { deriveItemId } from "../../../rules/identity/identifiers.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import type { BrowserPresentationMode, InstanceSelection, RunEnvelope, RunPriority, RunShape } from "../../../models/run/envelope.js";
import type { StepOmissions } from "../../../models/workflow/step-omission.js";
import { InstanceSelectionSchema } from "../../../models/run/envelope.js";
import { isTerminalRunState, type RunRecord } from "../../../models/run/record.js";
import { startSupersedeTargets } from "../../../models/run/start-supersede.js";
import { deriveCanonicalInputDigest, derivePlannedInputFingerprint, PlannedRunSchema, StartPlanRecordSchema } from "../../../models/run/start-plan.js";
import type { PlannedRun, StartPlanRecord, StartRefusal } from "../../../models/run/start-plan.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import type { WorkbookLibraryService } from "../../workbooks/workbook-library-service.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { parseTypedDate, type TypedDateControl } from "../../../models/workflow/ingress.js";
import { z } from "zod";
import { workbookInputBinding } from "../workbooks.js";
import { assertStartStepOmissionInputs } from "./step-selection.js";

import { launchRefusal } from "./launch-modes.js";
import { planInput } from "./plan-input.js";

export interface StartPlannerDeps {
  readonly workbooks?: Pick<WorkbookLibraryService, "createReferenceCapture">;
  readonly protectedSecrets?: ProtectedSecretSource;

  readonly authority: Readonly<{
    authority: Readonly<{ runs: Readonly<{ listByItem(input: unknown): readonly RunRecord[] }> }>;
  }>;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly planTtlMs: number;
}

export interface StartPlanRequest {
  readonly workbookReferences?: readonly z.infer<typeof WorkbookActiveSelectionSchema>[];
  readonly descriptor: AnyWorkflowDescriptor;
  readonly protectedSubmissionBindings?: readonly ProtectedInputBinding[];
  readonly retainedInputs?: readonly SchemaBoundCanonicalValue[];
  readonly interruptedRun?: RunRecord;
  readonly submissions: readonly unknown[];
  readonly requestedInstance?: InstanceSelection;
  readonly dryRun: boolean;
  readonly testSubject?: string;
  readonly browserMode?: BrowserPresentationMode;
  readonly captureBrowserScreenshots?: boolean;

  readonly stepOmissions?: StepOmissions;
  readonly priority: RunPriority;
  readonly shape: RunShape;
  readonly configFingerprint: string;
  readonly configSnapshotId: string;
  readonly plannedBy: string;
  readonly rerun?: RerunPlan;
  readonly supersedeRunId?: string;
}

export type ActiveStartConflict = Pick<RunEnvelope, "itemId" | "runId">;

export function resolveInstances(
  descriptor: AnyWorkflowDescriptor,
  requested: InstanceSelection | undefined,
): InstanceSelection {
  const systems = workflowProjections(descriptor).systems;
  const resolved: Record<string, string> = {};
  for (const system of systems) resolved[system] = "prod";
  for (const [system, instance] of Object.entries(requested ?? {})) {
    if (instance === "test") {
      throw new Error(`${descriptor.id} requested a retired test instance for ${system}`);
    }
    if (!systems.includes(system)) {
      throw new Error(`${descriptor.id} never reaches ${system}; it cannot resolve an instance for it`);
    }
    resolved[system] = instance;
  }
  return InstanceSelectionSchema.parse(resolved);
}

export function supportsDryRun(descriptor: AnyWorkflowDescriptor): boolean {
  return workflowDryRunSupport(descriptor).state === "supported";
}

export function dryRunRefusalMessage(descriptor: AnyWorkflowDescriptor): string {
  const support = workflowDryRunSupport(descriptor);
  if (support.state === "supported") {
    throw new Error(`${descriptor.id} supports a dry run; there is no refusal to describe`);
  }
  if (support.reason === "no-transaction-node") {
    return `${descriptor.id} has no transaction node, so a dry run would be indistinguishable from a real `
      + "run; start it for real or not at all";
  }
  if (support.reason === "descendant-declares-unsupported") {
    return `${descriptor.id} reaches ${support.workflowId} transaction node "${support.nodeId}", which declares dryRun:"unsupported"; start it for real or not at all`;
  }
  return `${descriptor.id} transaction node "${support.nodeId}" declares dryRun:"unsupported"; `
    + "start it for real or not at all";
}

function applyTypedDates(descriptor: AnyWorkflowDescriptor, submissions: readonly JsonValue[]):
  Readonly<{ submissions: readonly JsonValue[] }> | Readonly<{ refusal: string }> {
  const surface = descriptor.surfaces.inputRun?.typedInput;
  const controls = (surface?.controls ?? []).filter((control): control is TypedDateControl => "kind" in control && control.kind === "date");
  if (surface === undefined || controls.length === 0) return { submissions };
  const records = submissions.map(submission => {
    const fields = z.record(z.string(), JsonValueSchema).safeParse(submission);
    return fields.success ? { ...fields.data } : undefined;
  });
  for (const control of controls) {
    const refusal = applyDateControl(surface, control, records);
    if (refusal !== undefined) return refusal;
  }
  return { submissions: submissions.map((submission, index) => records[index] ?? submission) };
}

function applyDateControl(surface: NonNullable<NonNullable<AnyWorkflowDescriptor["surfaces"]["inputRun"]>["typedInput"]>,
  control: TypedDateControl, records: (Record<string, JsonValue> | undefined)[]) {
  const dates = new Set<string>();
  for (const record of records) {
    if (record === undefined) {
      if (control.required) return { refusal: control.refusal };
      continue;
    }
    const mode = surface.submitsMode === false ? surface.modes[0].value : record[surface.modeField];
    if (typeof mode !== "string" || !control.modes.includes(mode) || !control.requires.every(field => record[field] === true)) continue;
    const typed = record[control.field];
    if ((typed === undefined || typed === "") && !control.required) {
      delete record[control.field];
      continue;
    }
    const date = typeof typed === "string" ? parseTypedDate(typed) : undefined;
    if (date === undefined) return { refusal: control.refusal };
    dates.add(date);
    record[control.field] = date;
  }
  if (dates.size > 1) return { refusal: `${control.label} must be one date for every entry in this start.` };
}

function readSubmissions(request: StartPlanRequest) {
  const { descriptor } = request;
  const rawSubmissions: JsonValue[] = [];
  for (let index = 0; index < request.submissions.length; index += 1) {
    if (!Object.hasOwn(request.submissions, index)) {
      throw new Error(
        `start plan ${descriptor.id} entry ${String(index + 1)} is missing; submissions must be a dense array`,
      );
    }
    const submission = request.submissions[index];
    try {
      rawSubmissions.push(JsonValueSchema.parse(submission));
    } catch (error) {
      throw new Error(
        `start plan ${descriptor.id} entry ${String(index + 1)} is not strict JSON and cannot be retained: ${errorText(error)}`,
        { cause: error },
      );
    }
  }
  return rawSubmissions;
}

function prepareStart(deps: StartPlannerDeps, request: StartPlanRequest) {
  const { descriptor, interruptedRun } = request;
  const selections = WorkbookActiveSelectionSchema.array().parse(request.workbookReferences ?? []);
  const omittedSteps = request.stepOmissions?.filter(omission => omission.workflow === undefined).map(omission => omission.step);
  if (selections.some(selection => selection.entry > request.submissions.length)) throw new WorkbookLibraryError("WORKBOOK_INVALID");

  const rawSubmissions = readSubmissions(request);
  const typedDates = applyTypedDates(descriptor, rawSubmissions);
  const admittedSubmissions = interruptedRun === undefined
    ? admitProtectedInput(descriptor, "submissions" in typedDates ? typedDates.submissions : rawSubmissions,
      deps.protectedSecrets, { retained: request.retainedInputs, sourceBindings: request.protectedSubmissionBindings }) : [];
  const planning = workflowPlanning(descriptor);
  const now = IsoInstantSchema.parse(deps.clock.now().toISOString());
  const ingressSchemaHash = deriveSchemaHash(descriptor.input, "input");
  const canonicalSchemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  const resolvedInstance = resolveInstances(descriptor, request.requestedInstance);

  const captureReference = interruptedRun === undefined ? deps.workbooks?.createReferenceCapture() : undefined;
  const inputBinding = workbookInputBinding(descriptor.canonicalInput);
  return { request, deps, modeRefusal: launchRefusal(descriptor, request.dryRun), rawSubmissions, typedDates, admittedSubmissions, planning, now, ingressSchemaHash,
    canonicalSchemaHash, resolvedInstance, captureReference, inputBinding, selections, omittedSteps };
}

type StartContext = ReturnType<typeof prepareStart>;
type StartBatch = { planned: PlannedRun[]; refused: StartRefusal[]; seenItemIds: Set<string>; onActiveConflict?: (conflict: ActiveStartConflict) => void };

function planEntry(context: StartContext, batch: StartBatch, index: number, rawInput: JsonValue) {
  const { deps, request, planning } = context;
  const { descriptor } = request;
  const { refused, seenItemIds, onActiveConflict } = batch;
  const entry = PositiveIntSchema.parse(index + 1);
  const refuse = (code: StartRefusal["code"], message: string): void => {
    refused.push({ entry, rawInput, code, message });
  };
  if (request.dryRun && !supportsDryRun(descriptor)) {
    refuse("dry-run-unsupported", dryRunRefusalMessage(descriptor));
    return;
  }

  if (context.modeRefusal !== undefined) {
    refuse("capability-unavailable", context.modeRefusal);
    return;
  }
  const plannedInput = planInput(context, index, rawInput, refuse);
  if (plannedInput === undefined) return;
  const { input } = plannedInput;
  const { value: canonicalInput, protectedBindings: bindings = [] } = input;
  assertStartStepOmissionInputs(descriptor, request.stepOmissions, canonicalInput);
  const protectedSubject = hasProtectedSubject(bindings);
  const matchKey = protectedSubject ? protectedSubjectMatchKey(bindings, canonicalInput) : planning.matchKey(canonicalInput);
  const itemId = deriveItemId(descriptor.id, matchKey);
  if (seenItemIds.has(itemId)) {
    refuse("active-run-exists", `entry ${String(entry)} repeats ${matchKey}, which is already in this plan`);
    return;
  }

  const itemRuns = deps.authority.authority.runs.listByItem({ workflow: descriptor.id, itemId });
  const active = itemRuns.filter((run) => !isTerminalRunState(run.lifecycle));
  if (request.supersedeRunId !== undefined && !active.some((run) => run.envelope.runId === request.supersedeRunId)) {
    refuse("active-run-exists", `${matchKey} is not the item of the run this correction replaces`);
    return;
  }
  const blocker = active.find((run) => run.envelope.runId !== request.supersedeRunId);
  if (descriptor.enqueue === "reject-active" && blocker !== undefined) {
    const { envelope } = blocker;
    onActiveConflict?.({ itemId: envelope.itemId, runId: envelope.runId });
    refuse("active-run-exists", `${matchKey} already has an active run (${envelope.traceId})`);
    return;
  }

  appendEntry(context, batch, { rawInput, plannedInput, itemId, matchKey, itemRuns });
}

function appendEntry(context: StartContext, { seenItemIds, planned }: StartBatch, entry: {
  rawInput: JsonValue; plannedInput: NonNullable<ReturnType<typeof planInput>>; itemId: ReturnType<typeof deriveItemId>;
  matchKey: string; itemRuns: readonly RunRecord[];
}) {
  const { planning, request, omittedSteps } = context;
  const { descriptor } = request;
  const { rawInput, plannedInput, itemId, matchKey, itemRuns } = entry;
  const { input, workbookReferences } = plannedInput;
  const { value: canonicalInput, protectedBindings: bindings = [] } = input;
  const display = protectedSubjectDisplay(bindings, () => ({ title: planning.title(canonicalInput), subtitle: planning.subtitle(canonicalInput) }));
  const outputs = request.dryRun ? [] : planning.plannedOutputs(canonicalInput, workbookReferences.map(parseRunWorkbookReference)
    .filter(reference => reference.request.typeId === planning.workbookReference?.id), omittedSteps);
  seenItemIds.add(itemId);
  planned.push(PlannedRunSchema.parse({
    ...(outputs.length === 0 ? {} : { outputs }),
    ...(workbookReferences.length === 0 ? {} : { workbookReferences }),
    ...(descriptor.enqueue !== "supersede-active" && request.supersedeRunId === undefined ? {} : { supersedeTargets: startSupersedeTargets(itemRuns) }),
    itemId,
    ...display,
    rawInput,
    input,
    canonicalInputDigest: deriveCanonicalInputDigest(canonicalInput, bindings),
    matchKey,
  }));
}

export function planStart(deps: StartPlannerDeps, request: StartPlanRequest, onActiveConflict?: (conflict: ActiveStartConflict) => void): StartPlanRecord {
  const context = prepareStart(deps, request);
  const { descriptor, interruptedRun } = request;
  const { rawSubmissions, now, canonicalSchemaHash, ingressSchemaHash, resolvedInstance } = context;
  const planned: PlannedRun[] = [];
  const refused: StartRefusal[] = [];
  const seenItemIds = new Set<string>();
  const batch = { planned, refused, seenItemIds, onActiveConflict };
  for (const [index, rawInput] of (interruptedRun === undefined ? rawSubmissions : [interruptedRun.input.raw]).entries()) {
    planEntry(context, batch, index, rawInput);
  }

  return StartPlanRecordSchema.parse({
    startPlanId: deps.ids.uuid(),
    workflowId: descriptor.id,
    descriptorVersion: descriptor.version,
    descriptorFingerprint: descriptor.contractFingerprint,
    configFingerprint: request.configFingerprint,
    configSnapshotId: request.configSnapshotId,
    ingressSchemaHash,
    canonicalInputSchemaHash: canonicalSchemaHash,
    inputFingerprint: derivePlannedInputFingerprint(planned, ingressSchemaHash, canonicalSchemaHash, request),
    ...(request.requestedInstance === undefined ? {} : { requestedInstance: request.requestedInstance }),
    resolvedInstance,
    shape: request.shape,
    priority: request.priority,
    dryRun: request.dryRun,
    ...(request.testSubject === undefined ? {} : { testSubject: request.testSubject }),
    ...(request.browserMode === undefined ? {} : { browserMode: request.browserMode }),
    captureBrowserScreenshots: request.captureBrowserScreenshots ?? false,
    ...(request.stepOmissions === undefined ? {} : { stepOmissions: request.stepOmissions }),
    ...(request.rerun === undefined ? {} : { rerun: request.rerun }),
    planned,
    refused,
    plannedBy: request.plannedBy,
    plannedAt: now,
    expiresAt: IsoInstantSchema.parse(new Date(deps.clock.nowMs() + deps.planTtlMs).toISOString()),
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
}
