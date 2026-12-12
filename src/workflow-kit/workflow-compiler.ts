import { WorkbookReferenceLookupSchema, type RunWorkbookReference } from "../models/dashboard/workbooks.js";
import { PlannedRunOutputSchema } from "../models/dashboard/run-outputs.js";
import { validateRerunValueMappings } from "../models/validation/rerun-values.js";
import { ProtectedInputDeclarationSchema } from "../models/write-safety/protected-input.js";
import type { z } from "zod";
import { validateFailureCorrections, validateGateCorrections } from "../models/workflow/failure-correction.js";
import { FingerprintSchema, NodeIdSchema, WorkflowIdSchema } from "../rules/identity/ids.js";
import { StepLockReasonSchema } from "../models/workflow/step-omission.js";
import type { StepOmissionSpec, StepOmissions } from "../models/workflow/step-omission.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import type { GraphNodeBase, RuntimeFlowNode } from "../models/workflow/graph.js";
import type { WorkflowSurfaces } from "../models/workflow/ingress.js";
import { assertBooleanSelectionField, assertSchemaOffersPath } from "../models/validation/contract-boundary.js";
import type { AnyNodeEntry } from "./flow.js";
import { deriveNodePurposes, deriveTimeline, nodeByIdOrThrow } from "./workflow-projections.js";
import type { WorkflowDescriptor, WorkflowDescriptorSpec, WorkflowDryRunSupport } from "./workflow.js";
import { validateDeclaration, type Declaration } from "./workflow-validation.js";
import { parseWorkbookRequirement } from "./workflow-authoring.js";
import { deriveStepOmissions } from "./workflow-omissions.js";
import { deriveStartRows } from "./workflow-start-rows.js";

function assertSelections<I extends z.ZodType>(id: string, spec: Declaration<I>, nodes: readonly RuntimeFlowNode[]) {
  for (const step of spec.timeline ?? []) {
    if (step.selection === undefined) continue;
    const { inputField, selectedWhen } = step.selection;
    assertSchemaOffersPath(spec.flow.input, inputField, `${id}: start step ${step.key} selection`);
    const constant = spec.surfaces?.inputRun?.parser.constants?.find(constant => constant.field === inputField);
    if (constant?.value.kind !== "boolean") throw new Error(`${id}: start step ${step.key} selection requires a boolean default`);
    assertBooleanSelectionField(spec.flow.input, inputField, `${id}: start step ${step.key} ingress`);
    assertBooleanSelectionField(spec.canonicalInput, inputField, `${id}: start step ${step.key} canonical`);
    assertSelectionMembers(id, step, nodes, { inputField, selectedWhen });
  }
}

function assertSelectionMembers(
  id: string, step: { key: string; nodes: readonly string[] }, nodes: readonly RuntimeFlowNode[],
  { inputField, selectedWhen }: { inputField: string; selectedWhen: boolean },
): void {
  for (const member of step.nodes) {
    const node = nodes.find(node => node.id === member);
    if (node?.kind === "task" && node.when?.of.from === "input" && String(node.when.of.path) === inputField
      && (node.when.kind !== (selectedWhen ? "is-true" : "is-false"))) throw new Error(`${id}: start step ${step.key} selection contradicts its condition`);
  }
}

function deriveStepPlan<I extends z.ZodType>(id: string, spec: Declaration<I>, nodes: readonly RuntimeFlowNode[]) {
  assertSelections(id, spec, nodes);
  const stepOmissions = deriveStepOmissions(id, nodes, spec.timeline);
  const ocrStep = spec.surfaces.uploadRun?.ocrStep;
  if (ocrStep !== undefined && !stepOmissions.some(step => step.step === ocrStep)) {
    throw new Error(`${id}: PDF OCR step "${ocrStep}" must name an omittable step`);
  }
  const failureCorrections = spec.failureCorrections === undefined ? undefined : validateFailureCorrections(spec.flow.input, nodes, spec.failureCorrections);
  const gateCorrections = spec.gateCorrections === undefined ? undefined : validateGateCorrections(spec.flow.input, nodes, spec.gateCorrections);
  const rerunValues = deriveRerunValues(id, spec, nodes, stepOmissions);
  const omissionOfNode = indexOmissions(id, nodes, stepOmissions);
  const timeline = deriveTimeline(id, nodes, spec.timeline?.map(({ key, label, description, system, selection, operatorFields, nodes: members }) => ({ key, label, ...(description === undefined ? {} : { description }), ...(system === undefined ? {} : { system }), ...(operatorFields === undefined ? {} : { operatorFields }), ...(selection === undefined ? {} : { selection }), nodes: members })));
  const stepLocks = Object.freeze((spec.timeline ?? []).flatMap((step) =>
    step.locked === undefined ? [] : [Object.freeze({ step: step.key, reason: StepLockReasonSchema.parse(step.locked) })]));
  return { stepOmissions, failureCorrections, gateCorrections, rerunValues, omissionOfNode, timeline, stepLocks };
}

function deriveRerunValues<I extends z.ZodType>(id: string, spec: Declaration<I>, nodes: readonly RuntimeFlowNode[], stepOmissions: readonly StepOmissionSpec[]) {
  if (spec.rerunValues?.some((mapping) => mapping.targetStepKey !== undefined) === true) {
    throw new Error(`${id}: step Rerun values are derived from each manual field's replaces; declare only input mappings`);
  }
  const derivedRerunValues = stepOmissions.flatMap((omission) => omission.form.fields.flatMap((field) => field.replaces === undefined ? [] : [{
    nodeId: field.replaces.nodeId, fieldPath: field.replaces.path, label: field.label, targetStepKey: omission.step, targetFieldPath: field.key,
  }]));
  const declaredRerunValues = [...spec.rerunValues ?? [], ...derivedRerunValues];
  return declaredRerunValues.length === 0 ? undefined : validateRerunValueMappings({
    input: spec.flow.input, nodes, stepOmissions,
    ...(spec.protectedInputs === undefined ? {} : { protectedInputs: spec.protectedInputs }),
  }, declaredRerunValues);
}

function indexOmissions(id: string, nodes: readonly RuntimeFlowNode[], stepOmissions: readonly StepOmissionSpec[]) {
  const omissionOfNode = new Map<string, Readonly<{ step: string; produced: boolean }>>();
  for (const omission of stepOmissions) {
    for (const member of [...Object.keys(omission.produces), ...omission.skips ?? []]) {
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), `step "${omission.step}" manual entry`);
      if (node.kind === "gate" && omission.off === undefined) continue;
      omissionOfNode.set(member, Object.freeze({ step: omission.step, produced: Object.hasOwn(omission.produces, member) }));
    }
  }
  return omissionOfNode;
}

function projectSurfaces(spec: { surfaces: WorkflowSurfaces }, dryRun: WorkflowDryRunSupport) {
  return Object.freeze({
    ...spec.surfaces,
    ...(spec.surfaces.inputRun === undefined
      ? {}
      : { inputRun: Object.freeze({ ...spec.surfaces.inputRun, supportsDryRun: dryRun.state === "supported" }) }),
    ...(spec.surfaces.uploadRun === undefined
      ? {}
      : { uploadRun: Object.freeze({ ...spec.surfaces.uploadRun, supportsDryRun: dryRun.state === "supported" }) }),
  });
}

export function compileDescriptor<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  const Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  const D extends readonly (keyof S & string)[],
>(
  spec: WorkflowDescriptorSpec<InputSchema, ResultSchema, Nodes, Completion, S, D>,
) {
  const id = WorkflowIdSchema.parse(spec.id);
  const contractFingerprint = FingerprintSchema.parse(spec.contractFingerprint);
  const workbook = parseWorkbookRequirement(spec.requiredWorkbookFields, spec.workbookReference, spec.workbookCheck);
  const { requiredWorkbookFields, workbookReference, workbookCheck } = workbook;
  const referenceKeys = spec.referenceKeys;
  assertReferenceKeys(workbook, referenceKeys);
  const graph = validateDeclaration<InputSchema>(id, spec, workbook);
  const { nodes, declaredScenarios, dryRun } = graph;
  const { stepOmissions, failureCorrections, gateCorrections, rerunValues, omissionOfNode, timeline, stepLocks } = deriveStepPlan<InputSchema>(id, spec, nodes);
  const surfaces = projectSurfaces(spec, dryRun);
  const descriptor: WorkflowDescriptor<InputSchema, ResultSchema, Nodes, Completion, S, D> = Object.freeze({
    ...spec,
    ...(spec.protectedInputs === undefined ? {} : { protectedInputs: Object.freeze(ProtectedInputDeclarationSchema.array().max(1).parse(spec.protectedInputs)) }),
    id,
    contractFingerprint,
    requiredWorkbookFields,
    ...(workbookReference === undefined ? {} : { workbookReference }),
    ...(workbookCheck === undefined ? {} : { workbookCheck }),
    surfaces,
    input: spec.flow.input,
    result: spec.flow.result,
    nodes: spec.flow.nodes,
    scenarios: declaredScenarios,
    timeline,
    timelineDeclared: spec.timeline !== undefined,
    stepOmissions,
    stepLocks,
    startRows: deriveStartRows({ id, nodes, timeline, switchable: new Set([
      ...stepOmissions.map(({ step }) => step),
      ...(spec.timeline ?? []).flatMap((step) => step.selection === undefined ? [] : [step.key]),
    ]), declared: spec.rows, stopping: new Set(stepOmissions.filter(({ stop }) => stop !== undefined).map(({ step }) => step)) }),
    ...(rerunValues === undefined ? {} : { rerunValues }),
    ...(failureCorrections === undefined ? {} : { failureCorrections }),
    ...(gateCorrections === undefined ? {} : { gateCorrections }),
    nodePurposes: deriveNodePurposes(id, nodes, spec.nodePurposes),
  });
  return { descriptor, graph, omissionOfNode, referenceKeys, workbook };
}

function requireReferenceKeys<Input>(callback: ((input: Input) => readonly string[]) | undefined, input: Input): readonly string[] {
  if (callback === undefined) throw new Error("workbook reference keys declaration unavailable");
  return callback(input);
}

export function createPlanning<I extends z.ZodType>(
  spec: Declaration<I>, { requiredWorkbookFields, workbookReference, workbookCheck }: ReturnType<typeof parseWorkbookRequirement>,
  referenceKeys: Declaration<I>["referenceKeys"],
) {
  return Object.freeze({
    requiredWorkbookFields,
    ...(workbookReference === undefined ? {} : { workbookReference }),
    ...(workbookCheck === undefined ? {} : { workbookCheck }),
    plannedOutputs: (parsed: unknown, references: readonly RunWorkbookReference[], omittedSteps?: readonly string[]) =>
      PlannedRunOutputSchema.array().parse(spec.plannedOutputs?.(spec.canonicalInput.parse(parsed), references, omittedSteps) ?? []),
    requiresOcrProvider: (parsed: unknown, omissions?: StepOmissions) => spec.requiresOcrProvider?.(spec.canonicalInput.parse(parsed), omissions) ?? false,
    parseInput: (raw: unknown) => {
      const input = spec.flow.input.parse(raw);
      const lookups = workbookReference === undefined ? [] : [workbookReference.mode === "all"
        ? { mode: "all" as const, typeId: workbookReference.id, fields: [...requiredWorkbookFields] }
        : { typeId: workbookReference.id, keys: [...requireReferenceKeys(referenceKeys, input)], fields: [...requiredWorkbookFields] }];
      return { input, lookups: WorkbookReferenceLookupSchema.array().parse(lookups) };
    },
    parseCanonicalInput: (value: unknown) => spec.canonicalInput.parse(value),
    matchKey: (parsed: unknown) => spec.identity.matchKey(spec.canonicalInput.parse(parsed)),
    title: (parsed: unknown) => spec.presentation.title(spec.canonicalInput.parse(parsed)),
    subtitle: (parsed: unknown) => spec.presentation.subtitle?.(spec.canonicalInput.parse(parsed)),
    inputSubject: (parsed: unknown) => (typeof spec.inputSubject === "string"
      ? spec.inputSubject
      : spec.inputSubject(spec.canonicalInput.parse(parsed))),
  });
}

function assertReferenceKeys(
  { workbookReference }: ReturnType<typeof parseWorkbookRequirement>, referenceKeys: ((input: never) => readonly string[]) | undefined,
): void {
  if (workbookReference?.mode === "all" && referenceKeys !== undefined
    || workbookReference?.mode === "keys" && referenceKeys === undefined
    || workbookReference === undefined && referenceKeys !== undefined) throw new Error("invalid workbook reference keys declaration");
}
