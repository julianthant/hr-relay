import { z } from "zod";
import {
  EnqueueReadinessSchema,
  IntakePlanManifestSchema,
  RerunDiffSchema,
  ValidRowSchema,
  type EnqueueReadiness,
  type IntakeCorrectionSchema,
  type IntakeExclusionSchema,
  type IntakePlanManifest,
  type RerunDiff,
  type RowReject,
  type SourceRowDispositionSchema,
} from "../../models/intake/manifest.js";
import { FingerprintSchema } from "../identity/ids.js";

type ManifestInput = {
  manifestId: string;
  workflow: string;
  source: { artifactId: string; sha256: string; originalName: string };
  mappingFingerprint: string;
  mappingSnapshotHash: string;
  intakeProjectionFingerprint: string;
  workflowContractFingerprint: string;
  canonicalInputSchemaHash: string;
  createdAt: string;
  sourceRows: number;
  valid: readonly { sourceRow: number; itemId: string; inputHash: string; parsedInput: unknown }[];
  currentRejects: ReadonlyMap<number, readonly string[]>;
  rejectionHistory: readonly RowReject[];
  corrections: readonly z.input<typeof IntakeCorrectionSchema>[];
  exclusions: readonly z.input<typeof IntakeExclusionSchema>[];
};

function classifyRows(args: ManifestInput) {
  const excluded = new Set(args.exclusions.map((exclusion) => exclusion.sourceRow));
  const validByRow = new Map(args.valid.map((row) => [row.sourceRow, row]));

  const dispositions: z.input<typeof SourceRowDispositionSchema>[] = [];
  for (let sourceRow = 1; sourceRow <= args.sourceRows; sourceRow += 1) {
    if (excluded.has(sourceRow)) {
      dispositions.push({ sourceRow, disposition: "excluded", currentRejectIds: [] });
      continue;
    }
    const current = args.currentRejects.get(sourceRow) ?? [];
    if (current.length > 0) {
      dispositions.push({ sourceRow, disposition: "rejected", currentRejectIds: [...current] });
      continue;
    }
    const validRow = validByRow.get(sourceRow);
    if (validRow === undefined) {
      throw new Error(
        `intake manifest cannot be built: source row ${String(sourceRow)} is neither valid, rejected, nor excluded`,
      );
    }
    dispositions.push({ sourceRow, disposition: "valid", itemId: validRow.itemId, currentRejectIds: [] });
  }
  return { excluded, dispositions };
}

export function buildIntakeManifest(args: ManifestInput): IntakePlanManifest {
  const { excluded, dispositions } = classifyRows(args);
  return IntakePlanManifestSchema.parse({
    version: 1,
    manifestId: args.manifestId,
    workflow: args.workflow,
    source: args.source,
    mappingFingerprint: args.mappingFingerprint,
    mappingSnapshotHash: args.mappingSnapshotHash,
    intakeProjectionFingerprint: args.intakeProjectionFingerprint,
    workflowContractFingerprint: args.workflowContractFingerprint,
    canonicalInputSchemaHash: args.canonicalInputSchemaHash,
    createdAt: args.createdAt,
    totals: {
      sourceRows: args.sourceRows,
      valid: dispositions.filter((row) => row.disposition === "valid").length,
      rejected: dispositions.filter((row) => row.disposition === "rejected").length,
      rejectionEvents: args.rejectionHistory.length,
      excluded: dispositions.filter((row) => row.disposition === "excluded").length,
      corrected: args.corrections.length,
    },
    sourceRowDispositions: dispositions,
    validRows: args.valid
      .filter((row) => !excluded.has(row.sourceRow) && (args.currentRejects.get(row.sourceRow) ?? []).length === 0)
      .map((row) => ({
        sourceRow: row.sourceRow,
        itemId: row.itemId,
        inputHash: row.inputHash,
        parsedInput: row.parsedInput,
      })),
    rejectedRows: args.rejectionHistory,
    corrections: args.corrections,
    exclusions: args.exclusions,
  });
}

const CurrentRerunStateSchema = z.strictObject({
  sourceSha256: FingerprintSchema,
  mappingSnapshotHash: FingerprintSchema,
  intakeProjectionFingerprint: FingerprintSchema,
  workflowContractFingerprint: FingerprintSchema,
  canonicalInputSchemaHash: FingerprintSchema,
  validRows: z.array(ValidRowSchema),
});

type RerunChange = z.infer<typeof RerunDiffSchema> extends infer Diff
  ? Diff extends { kind: "changed"; changes: readonly (infer Change)[] } ? Change : never
  : never;

export function rerunDiff(
  manifest: IntakePlanManifest,
  current: {
    sourceSha256: string;
    mappingSnapshotHash: string;
    intakeProjectionFingerprint: string;
    workflowContractFingerprint: string;
    canonicalInputSchemaHash: string;
    validRows: readonly z.input<typeof ValidRowSchema>[];
  },
): RerunDiff {
  const priorManifest = IntakePlanManifestSchema.parse(manifest);
  const currentState = CurrentRerunStateSchema.parse(current);
  const changes: RerunChange[] = [];
  const compare = (
    what: "source-artifact" | "mapping" | "intake-projection" | "workflow-contract" | "canonical-input-schema",
    was: string,
    now: string,
  ): void => {
    if (was !== now) changes.push({ what, was, now });
  };
  compare("source-artifact", priorManifest.source.sha256, currentState.sourceSha256);
  compare("mapping", priorManifest.mappingSnapshotHash, currentState.mappingSnapshotHash);
  compare("intake-projection", priorManifest.intakeProjectionFingerprint, currentState.intakeProjectionFingerprint);
  compare("workflow-contract", priorManifest.workflowContractFingerprint, currentState.workflowContractFingerprint);
  compare("canonical-input-schema", priorManifest.canonicalInputSchemaHash, currentState.canonicalInputSchemaHash);

  const priorItemIds = new Set(priorManifest.validRows.map((row) => row.itemId));
  const currentItemIds = new Set(currentState.validRows.map((row) => row.itemId));
  if (currentItemIds.size !== currentState.validRows.length) {
    throw new Error("rerun diff current plan repeats a valid item identity");
  }
  const added = currentState.validRows.filter((row) => !priorItemIds.has(row.itemId));
  const removed = priorManifest.validRows.filter((row) => !currentItemIds.has(row.itemId));
  const priorByItemId = new Map(priorManifest.validRows.map((row) => [row.itemId, row]));
  const changedInputs = currentState.validRows.flatMap((row) => {
    const prior = priorByItemId.get(row.itemId);
    return prior !== undefined && prior.inputHash !== row.inputHash
      ? [{ itemId: row.itemId, sourceRow: row.sourceRow, beforeInputHash: prior.inputHash, afterInputHash: row.inputHash,
        beforeInput: prior.parsedInput, afterInput: row.parsedInput }]
      : [];
  });

  return changes.length === 0 && added.length === 0 && removed.length === 0 && changedInputs.length === 0
    ? RerunDiffSchema.parse({ kind: "same-plan" })
    : RerunDiffSchema.parse({ kind: "changed", changes, added, removed, changedInputs });
}

export function enqueueReadiness(manifest: IntakePlanManifest): EnqueueReadiness {
  const unresolved = manifest.sourceRowDispositions
    .filter((row) => row.disposition === "rejected")
    .map((row) => row.sourceRow)
    .sort((left, right) => left - right);
  if (unresolved.length > 0) {
    return EnqueueReadinessSchema.parse({
      ready: false,
      reason: "unresolved-rejections",
      message:
        `${String(unresolved.length)} of ${String(manifest.totals.sourceRows)} source rows are still rejected; `
        + "fix each cell or exclude the row before running",
      unresolvedRows: unresolved,
    });
  }
  if (manifest.totals.valid === 0) {
    return EnqueueReadinessSchema.parse({
      ready: false,
      reason: "no-valid-rows",
      message: "this file produced no valid rows; nothing would be enqueued",
      unresolvedRows: [],
    });
  }
  return EnqueueReadinessSchema.parse({ ready: true, enqueueCount: manifest.totals.valid });
}
