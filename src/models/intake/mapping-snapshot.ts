import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, WorkflowIdSchema, type Fingerprint, type IntakeTargetFieldId } from "../../rules/identity/ids.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { ColumnBinding, DetectedColumn } from "./mapping.js";

export function headerFingerprint(columns: readonly DetectedColumn[]): Fingerprint {
  const pairs = columns
    .map(({ normalizedHeader, occurrence }) => ({ header: normalizedHeader, occurrence }))
    .sort((left, right) =>
      left.header === right.header
        ? left.occurrence - right.occurrence
        : left.header.localeCompare(right.header));
  return FingerprintSchema.parse(sha256Hex(`hrauto:intake-header:v1\0${canonicalJsonStringify(pairs)}`));
}

export function deriveMappingSnapshotHash(snapshot: Readonly<{
  workflow: string;
  sheet: string;
  headerRowIndex: number;
  headerFingerprint: string;
  bindings: readonly ColumnBinding[];
  constants: readonly { targetFieldId: IntakeTargetFieldId; value: unknown }[];
}>): Fingerprint {
  const byTarget = (left: { targetFieldId: string }, right: { targetFieldId: string }): number =>
    left.targetFieldId.localeCompare(right.targetFieldId);
  return FingerprintSchema.parse(sha256Hex(`hrauto:intake-mapping-snapshot:v1\0${canonicalJsonStringify({
    workflow: WorkflowIdSchema.parse(snapshot.workflow),
    sheet: snapshot.sheet,
    headerRowIndex: snapshot.headerRowIndex,
    headerFingerprint: FingerprintSchema.parse(snapshot.headerFingerprint),
    bindings: [...snapshot.bindings].sort(byTarget).map((binding) => ({
      targetFieldId: binding.targetFieldId,
      canonicalFieldId: binding.canonicalFieldId,
      sourceColumnId: binding.sourceColumnId,
    })),
    constants: [...snapshot.constants].sort(byTarget).map((constant) => ({
      targetFieldId: constant.targetFieldId,
      value: constant.value,
    })),
  })}`));
}
