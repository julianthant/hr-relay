import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import {
  workflowTerminalResultExecution,
  type AnyWorkflowDescriptor,
} from "../../../workflow-kit/workflow.js";
import type { Clock } from "../../../rules/time/clock.js";
import { RunRecordSchema } from "../../../models/run/record.js";
import {
  TerminalDependencyEvidenceSchema,
  type RunResultRecord,
} from "../../../models/run/result.js";

export { TerminalDependencyEvidenceSchema };

type ResultOptions = { clock: Clock; schemaReader?: EvidenceSchemaReader };

export function buildRunResult(
  descriptor: AnyWorkflowDescriptor,
  currentRun: unknown,
  evidence: unknown,
  { clock, schemaReader }: ResultOptions,
): Readonly<{ record: RunResultRecord; authorization: object }> {
  return workflowTerminalResultExecution(descriptor).build(
    RunRecordSchema.parse(currentRun),
    evidence,
    clock,
    schemaReader,
  );
}

export function buildRunPreviewResult(
  descriptor: AnyWorkflowDescriptor,
  currentRun: unknown,
  { preview, evidence, clock, schemaReader }: ResultOptions & { preview: unknown; evidence: unknown },
): Readonly<{ record: RunResultRecord; authorization: object }> {
  return workflowTerminalResultExecution(descriptor).buildPreview(
    { currentRun: RunRecordSchema.parse(currentRun),
    preview,
    evidence,
    clock,
    schemaReader },
  );
}
