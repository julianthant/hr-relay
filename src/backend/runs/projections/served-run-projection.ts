import type { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import { RerunValuesSnapshotSchema } from "../../../models/dashboard/rerun-values.js";
import { RunWorkbookWritesWireSchema } from "../../../models/dashboard/run-detail.js";
import { RedactedFieldSchema } from "../../../rules/redaction/redaction.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { createCanaryEvidenceRedactor, hasProtectedWorkbookReference } from "../start/protected-input.js";

const WITHHELD = "Protected test subject";
const CONTROL_FIELDS = new Set([
  "state", "kind", "status", "type", "phase", "section", "outcome", "disposition", "direction", "tone", "level", "code", "mark",
  "runId", "parentRunId", "itemId", "traceId", "workflowId", "workflow", "nodeId", "taskId", "gateId", "spanPath", "fieldPath",
  "surfaceKind", "panelKind", "command", "classification", "transform", "key", "field", "fieldId", "via", "arm", "id", "stepKey",
  "system", "instance", "intent", "icon", "placement", "availableSections", "result", "writeState", "priority", "approvalShape",
  "cancelledBy", "requestedBy", "originKind", "sourceKind", "mode", "coverage", "i9Status", "declaration", "reasonCode",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Apply the retained run's canary policy at the operator wire boundary. */
export function serveRunProjection<S extends z.ZodType>(schema: S, value: unknown, run: RunRecord,
  getRun?: (id: string) => RunRecord | undefined): z.output<S> {
  const parent = run.envelope.parent?.edgeId === "onboarding-i9-lookup" && run.envelope.workflow === "i9-lookup"
    ? getRun?.(run.envelope.parent.runId) : undefined;
  const inputs = [run.input, ...(parent?.envelope.workflow === "onboarding" ? [parent.input] : [])]
    .filter(input => input.parsed.protectedBindings.some(binding => binding.kind === "test-data-local"));
  if (inputs.length === 0) return schema.parse(value);

  const policies = inputs.map(createCanaryEvidenceRedactor);
  const protect: ReturnType<typeof createCanaryEvidenceRedactor> = field => policies.reduce((safe, policy) => policy(safe), field);
  const privateValue = (input: unknown, diagnostic = false) => {
    const value = JsonValueSchema.parse(input);
    return protect({ key: "value", state: "allowed", classification: diagnostic ? "safe-diagnostic" : "sensitive-hr", transform: "allow", value }).state === "redacted";
  };

  const project = (input: unknown, field?: string): unknown => {
    if (typeof input === "string") return privateValue(input, field !== undefined && CONTROL_FIELDS.has(field)) ? WITHHELD : input;
    if (Array.isArray(input)) return input.map((entry: unknown) => project(entry, field));
    if (!isRecord(input)) return input;
    if ("transform" in input && "classification" in input) {
      const evidence = RedactedFieldSchema.safeParse(input);
      if (evidence.success) return protect(evidence.data);
    }
    if (input.mark === "Typed by hand" || input.mark === "From the earlier run") {
      const { value: typed, ...display } = input;
      if (typeof typed === "string" && privateValue(typed)) return project({ ...display, withheld: true });
    }
    return Object.fromEntries(Object.entries(input).map(([key, entry]) => [key, project(entry, key)]));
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
  if (Object.is(schema, RunWorkbookWritesWireSchema)) {
    const workbook = RunWorkbookWritesWireSchema.parse(value);
    value = {
      ...workbook,
      referenceChoices: workbook.referenceChoices?.filter(choice => !privateValue({
        libraryId: choice.libraryId, referenceDigest: choice.referenceDigest, key: choice.key,
      }, true)),
      operations: workbook.operations.filter(operation => !privateValue(operation.receipt)),
    };
  }
  return schema.parse(project(value));
}
