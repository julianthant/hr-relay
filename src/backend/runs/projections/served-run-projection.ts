import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import { RerunValuesSnapshotSchema } from "../../../models/dashboard/rerun-values.js";
import {
  ContextDataSectionSchema, LogRowWireSchema, ObservedLogRowWireSchema, RunDetailSectionResponseSchema, RunDetailWireSchema, RunWorkbookWritesWireSchema,
} from "../../../models/dashboard/run-detail.js";
import { QueueSurfaceWireSchema } from "../../../models/dashboard/projection.js";
import { NotificationDisplayContextSchema } from "../../../models/dashboard/notification-wire.js";
import { CrossDateSearchResultSchema } from "../../../models/dashboard/search.js";
import { NoteFieldWireSchema } from "../../../models/events/span-wire.js";
import { isOnboardingI9LookupDelegation, ONBOARDING_I9_LOOKUP_EDGE_ID } from "../../../models/workflows/i9-lookup/input.js";
import { RedactedFieldSchema } from "../../../rules/redaction/redaction.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { createCanaryEvidenceRedactor, hasProtectedWorkbookReference } from "../start/protected-input.js";

type ResolveDescriptor = (workflow: string) => AnyWorkflowDescriptor | undefined;

function hidesRunSubject(owner: AnyWorkflowDescriptor | undefined) {
  return owner?.presentation?.hideSubject || owner?.surfaces.uploadRun !== undefined;
}

export function privateRunTitle(run: RunRecord, resolve: ResolveDescriptor, getRun: (id: string) => RunRecord | undefined,
  privacyDescriptor?: ResolveDescriptor) {
  const descriptor = resolve(run.envelope.workflow);
  let current: RunRecord | undefined = run;
  const seen = new Set<string>();
  while (current !== undefined) {
    const { workflow, parent, runId } = current.envelope;
    if (seen.has(runId)) throw new Error("cyclic-run-parent");
    seen.add(runId);
    const owner = (current === run ? descriptor : resolve(workflow)) ?? privacyDescriptor?.(workflow);
    if (hidesRunSubject(owner)) {
      const label = descriptor?.label ?? "Run";
      return run.runNumber === undefined ? label : `${label} ${run.runNumber}`;
    }
    if (parent === undefined) return undefined;
    current = getRun(parent.runId);
  }
  return descriptor?.label;
}

const WITHHELD = "Protected test subject";
export const PROTECTED_DISPLAY_NAME_REASON = "the operator's display name is withheld because this run carries protected input";
export const RunSubjectTitleSchema = z.string();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function wireArm(schema: z.ZodType | undefined, value: unknown): z.ZodType | undefined {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodReadonly || schema instanceof z.ZodDefault) {
    const inner: unknown = schema.unwrap();
    return wireArm(inner instanceof z.ZodType ? inner : undefined, value);
  }
  if (schema === LogRowWireSchema && isRecord(value)) {
    return LogRowWireSchema.options.find(option => option.shape.kind.value === value.kind);
  }
  if (schema === RunDetailSectionResponseSchema && isRecord(value)) {
    return RunDetailSectionResponseSchema.options.find(option => option.shape.section.value === value.section);
  }
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const options: readonly unknown[] = schema.options;
    const arm = options.find((option): option is z.ZodType => option instanceof z.ZodType && option.safeParse(value).success);
    return wireArm(arm, value);
  }
  return schema;
}

declare const servedRunProjection: unique symbol;
export type ServedRunProjection<T> = T & { readonly [servedRunProjection]: true };

function canaryInputs(run: RunRecord, getRun?: (id: string) => RunRecord | undefined) {
  const edge = run.envelope.parent;
  const parent = edge?.edgeId === ONBOARDING_I9_LOOKUP_EDGE_ID ? getRun?.(edge.runId) : undefined;
  return [run.input, ...(parent !== undefined && edge !== undefined
    && isOnboardingI9LookupDelegation(parent.envelope.workflow, edge.edgeId, run.envelope.workflow) ? [parent.input] : [])]
    .filter(input => input.parsed.protectedBindings.some(binding => binding.kind === "test-data-local"));
}

function canaryPolicy(inputs: ReturnType<typeof canaryInputs>) {
  const policies = inputs.map(createCanaryEvidenceRedactor);
  const protect: ReturnType<typeof createCanaryEvidenceRedactor> = field => policies.reduce((safe, policy) => policy(safe), field);
  const privateValue = (input: unknown, diagnostic = false) => protect({ key: "value", state: "allowed",
    classification: diagnostic ? "safe-diagnostic" : "sensitive-hr", transform: "allow", value: JsonValueSchema.parse(input) }).state === "redacted";
  return { protect, privateValue };
}

export function runCanaryValueTest(run: RunRecord, getRun?: (id: string) => RunRecord | undefined) {
  const inputs = canaryInputs(run, getRun);
  return inputs.length === 0 ? () => false : canaryPolicy(inputs).privateValue;
}

type Policy = ReturnType<typeof canaryPolicy>;

function projectDisplay(input: Record<string, unknown>, declared: z.ZodType | undefined, arm: z.ZodType | undefined, policy: Policy) {
  const { protect, privateValue } = policy;
  const withhold = (text: string) => privateValue(text) ? WITHHELD : text;
  if (Object.is(arm, RunDetailWireSchema.shape.header)) {
    const header = RunDetailWireSchema.shape.header.parse(input);
    return { ...header, title: withhold(header.title) };
  }
  if (Object.is(declared, NotificationDisplayContextSchema)) {
    const display = NotificationDisplayContextSchema.parse(input);
    return display.state === "available" ? { ...display, subject: withhold(display.subject) } : display;
  }
  if (Object.is(declared, CrossDateSearchResultSchema)) {
    const result = CrossDateSearchResultSchema.parse(input);
    const { subject } = result.metadata;
    return { ...result, ...(result.displayTitle === undefined ? {} : { displayTitle: withhold(result.displayTitle) }),
      metadata: subject.state === "available" && privateValue(subject.value)
        ? { ...result.metadata, subject: { state: "unavailable", reason: "withheld" } } : result.metadata };
  }
  if (Object.is(declared, NoteFieldWireSchema)) {
    const field = NoteFieldWireSchema.parse(input);
    return field.kind === "text" || field.kind === "basename" ? { ...field, value: withhold(field.value) } : field;
  }
  if (Object.is(arm, ObservedLogRowWireSchema)) {
    const row = {
      ...input,
      points: ObservedLogRowWireSchema.shape.points.parse(input.points),
      displayFields: ObservedLogRowWireSchema.shape.displayFields.parse(input.displayFields),
    };
    const points = row.points.map(point => ({ ...point, values: point.values.map(protect) }));
    return { ...row, points, ...(row.displayFields === undefined ? {} : {
      displayFields: row.displayFields.map((field, index) => "value" in field
        && points[index]?.values.some((value, fieldIndex) => value !== row.points[index]?.values[fieldIndex])
        ? { ...field, value: "Redacted" } : field),
    }) };
  }
}

function projectFields(input: Record<string, unknown>, declared: z.ZodType | undefined, arm: z.ZodType | undefined, { privateValue }: Policy) {
  let record = input;
  if (Object.is(declared, QueueSurfaceWireSchema)) {
    const row = QueueSurfaceWireSchema.parse(record);
    if (row.displayName.state === "present") {
      record = { ...row, displayName: { state: "absent", reason: PROTECTED_DISPLAY_NAME_REASON } };
    }
  }
  if (Object.is(arm, ContextDataSectionSchema.shape.entries.element)) {
    const entry = ContextDataSectionSchema.shape.entries.element.parse(record);
    if (entry.valueState === "present" && privateValue(entry.valueRedacted)) {
      record = { ...entry, valueState: "redacted", valueRedacted: WITHHELD };
    }
  }
  if (Object.is(arm, RunWorkbookWritesWireSchema)) {
    const workbook = RunWorkbookWritesWireSchema.parse(record);
    record = {
      ...workbook,
      referenceChoices: workbook.referenceChoices?.filter(choice => !privateValue({
        libraryId: choice.libraryId, referenceDigest: choice.referenceDigest, key: choice.key,
      }, true)),
      operations: workbook.operations.filter(operation => !privateValue(operation.receipt)),
    };
  }
  return record;
}

function project(input: unknown, declared: z.ZodType | undefined, policy: Policy): unknown {
  const { protect, privateValue } = policy;
  const withhold = (text: string) => privateValue(text) ? WITHHELD : text;
  if (Object.is(declared, RunSubjectTitleSchema)) return withhold(RunSubjectTitleSchema.parse(input));
  const arm = wireArm(declared, input);
  if (Array.isArray(input)) {
    const element: unknown = arm instanceof z.ZodArray ? arm.element : undefined;
    return input.map((entry: unknown) => project(entry, element instanceof z.ZodType ? element : undefined, policy));
  }
  if (!isRecord(input)) return input;
  const display = projectDisplay(input, declared, arm, policy);
  if (display !== undefined) return display;
  if ("transform" in input && "classification" in input) {
    const evidence = RedactedFieldSchema.safeParse(input);
    if (evidence.success) return protect(evidence.data);
  }
  const record = projectFields(input, declared, arm, policy);
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => {
    const child: unknown = arm instanceof z.ZodObject ? arm.shape[key] : undefined;
    return [key, project(entry, child instanceof z.ZodType ? child : undefined, policy)];
  }));
}

export function serveRunProjection<S extends z.ZodType>(schema: S, value: unknown, run: RunRecord | undefined,
  getRun?: (id: string) => RunRecord | undefined): ServedRunProjection<z.output<S>>;
export function serveRunProjection<S extends z.ZodType>(schema: S, value: unknown, run: RunRecord | undefined,
  getRun?: (id: string) => RunRecord | undefined): z.output<S> {
  const inputs = run === undefined ? [] : canaryInputs(run, getRun);
  if (inputs.length === 0) return schema.parse(value);
  const policy = canaryPolicy(inputs);
  const { privateValue } = policy;
  if (Object.is(schema, RerunValuesSnapshotSchema)) {
    const { sourceInput, values, typed, spreadsheets, ...snapshot } = RerunValuesSnapshotSchema.parse(value);
    value = { ...snapshot,
      sourceInput: "value" in sourceInput && privateValue(sourceInput.value) ? { state: "unavailable", reason: "protected" } : sourceInput,
      values: values.map(candidate => {
        if (candidate.state === "unavailable" || !privateValue(candidate.value)) return candidate;
        const { value: _value, checkpoint: _checkpoint, provenance: _provenance, ...coordinate } = candidate;
        return { ...coordinate, state: "unavailable", reason: "protected" };
      }),
      ...(typed === undefined ? {} : { typed: typed.filter(entry => !privateValue(entry.facts)) }),
      ...(spreadsheets === undefined || inputs.some(input => hasProtectedWorkbookReference(input.parsed.protectedBindings)) ? {} : { spreadsheets }),
    };
  }
  return schema.parse(project(value, schema, policy));
}
