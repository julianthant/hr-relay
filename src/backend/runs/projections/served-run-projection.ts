import { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import { RerunValuesSnapshotSchema } from "../../../models/dashboard/rerun-values.js";
import { RunWorkbookWritesWireSchema, TimelineUsesTypedWireSchema, usesTypedLine } from "../../../models/dashboard/run-detail.js";
import { isOnboardingI9LookupDelegation, ONBOARDING_I9_LOOKUP_EDGE_ID } from "../../../models/workflows/i9-lookup/input.js";
import { RedactedFieldSchema } from "../../../rules/redaction/redaction.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { createCanaryEvidenceRedactor, hasProtectedWorkbookReference } from "../start/protected-input.js";

const WITHHELD = "Protected test subject";
// Wire tags and authority references can share words with a roster name.
const CONTROL_FIELDS = new Set([
  "state", "kind", "status", "type", "phase", "section", "outcome", "disposition", "direction", "tone", "level", "code", "mark",
  "runId", "parentRunId", "itemId", "traceId", "workflowId", "workflow", "nodeId", "taskId", "gateId", "gateNodeId", "spanPath", "fieldPath",
  "surfaceKind", "panelKind", "command", "classification", "transform", "key", "field", "fieldId", "via", "arm", "id", "stepKey", "categoryKey",
  "system", "instance", "intent", "icon", "placement", "availableSections", "result", "writeState", "priority", "approvalShape",
  "cancelledBy", "requestedBy", "originKind", "sourceKind", "mode", "coverage", "i9Status", "declaration", "reasonCode",
  "dir", "assertedStep", "typedMark", "valueState", "override", "browserMode", "notRunReason", "step",
  "obligation", "verdict", "confidence", "completion", "proofSource", "proofRef", "evidence", "supersedes",
  "commandId", "nextCursor", "partitionDay", "deletedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function wireArm(schema: z.ZodType | undefined, value: unknown): z.ZodType | undefined {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodReadonly || schema instanceof z.ZodDefault) {
    const inner: unknown = schema.unwrap();
    return wireArm(inner instanceof z.ZodType ? inner : undefined, value);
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

/** Apply the retained run's canary policy at the operator wire boundary. */
export function serveRunProjection<S extends z.ZodType>(schema: S, value: unknown, run: RunRecord | undefined,
  getRun?: (id: string) => RunRecord | undefined): ServedRunProjection<z.output<S>>;
export function serveRunProjection<S extends z.ZodType>(schema: S, value: unknown, run: RunRecord | undefined,
  getRun?: (id: string) => RunRecord | undefined): z.output<S> {
  if (run === undefined) return schema.parse(value);
  const edge = run.envelope.parent;
  const parent = edge?.edgeId === ONBOARDING_I9_LOOKUP_EDGE_ID ? getRun?.(edge.runId) : undefined;
  const inputs = [run.input, ...(parent !== undefined && edge !== undefined
    && isOnboardingI9LookupDelegation(parent.envelope.workflow, edge.edgeId, run.envelope.workflow) ? [parent.input] : [])]
    .filter(input => input.parsed.protectedBindings.some(binding => binding.kind === "test-data-local"));
  if (inputs.length === 0) return schema.parse(value);

  const policies = inputs.map(createCanaryEvidenceRedactor);
  const protect: ReturnType<typeof createCanaryEvidenceRedactor> = field => policies.reduce((safe, policy) => policy(safe), field);
  const privateValue = (input: unknown, diagnostic = false) => {
    const value = JsonValueSchema.parse(input);
    return protect({ key: "value", state: "allowed", classification: diagnostic ? "safe-diagnostic" : "sensitive-hr", transform: "allow", value }).state === "redacted";
  };

  const project = (input: unknown, declared?: z.ZodType, field?: string): unknown => {
    const arm = wireArm(declared, input);
    if (typeof input === "string") {
      if (arm instanceof z.ZodLiteral || arm instanceof z.ZodEnum) return input;
      return privateValue(input, field !== undefined && CONTROL_FIELDS.has(field)) ? WITHHELD : input;
    }
    if (Array.isArray(input)) {
      const element: unknown = arm instanceof z.ZodArray ? arm.element : undefined;
      return input.map((entry: unknown) => project(entry, element instanceof z.ZodType ? element : undefined, field));
    }
    if (!isRecord(input)) return input;
    if (Object.is(arm, TimelineUsesTypedWireSchema)) {
      const labels = TimelineUsesTypedWireSchema.parse(input).labels.map(label => privateValue(label) ? WITHHELD : label);
      return { labels, line: usesTypedLine(labels) };
    }
    if ("transform" in input && "classification" in input) {
      const evidence = RedactedFieldSchema.safeParse(input);
      if (evidence.success) return protect(evidence.data);
    }
    let record = input;
    if (input.mark === "Typed by hand" || input.mark === "From the earlier run") {
      const { value: typed, ...display } = input;
      if (typeof typed === "string" && privateValue(typed)) record = { ...display, withheld: true };
    }
    if (record.valueState === "present" && typeof record.valueRedacted === "string" && privateValue(record.valueRedacted)) {
      record = { ...record, valueState: "redacted", valueRedacted: WITHHELD };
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
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => {
      const child: unknown = arm instanceof z.ZodObject ? arm.shape[key] : undefined;
      return [key, project(entry, child instanceof z.ZodType ? child : undefined, key)];
    }));
  };

  // A redacted value cannot be copied into a new run or used as a workbook address.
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
  return schema.parse(project(value, schema));
}
