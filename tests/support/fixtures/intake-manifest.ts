import { z } from "zod";
import {
  IntakePlanManifestSchema,
  type IntakeCorrectionSchema,
  type IntakeExclusionSchema,
  type IntakePlanManifest,
  type RowReject,
  type SourceRowDispositionSchema,
} from "../../../src/models/intake/manifest.js";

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
