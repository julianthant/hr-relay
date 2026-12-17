import { z } from "zod";
import { ArtifactRefSchema } from "../artifacts/artifacts.js";
import { ActorIdSchema, FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema } from "../../rules/identity/ids.js";
import {
  OPERATOR_XLSX_MEDIA_TYPE, OperatorXlsxSearchSelectionSchema, OperatorXlsxActivitySelectionSchema,
  OperatorXlsxExportIdSchema,
} from "./xlsx-documents.js";

export * from "./xlsx-documents.js";

const OperatorXlsxSearchFileNameSchema = z.string()
  .regex(/^hr-run-search-\d{4}-\d{2}-\d{2}-g\d+\.xlsx$/u);
const OperatorXlsxActivityFileNameSchema = z.string()
  .regex(/^hr-activity-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.xlsx$/u);

function operatorXlsxDownloadEvidenceSchema<FilenameSchema extends z.ZodType<string>>(
  filename: FilenameSchema,
) {
  return z.strictObject({
  filename,
  mediaType: z.literal(OPERATOR_XLSX_MEDIA_TYPE),
  contentDisposition: z.string().min(1),
  byteLength: z.number().int().positive(),
  sha256: FingerprintSchema,
  });
}

const OperatorXlsxExportEvidenceBaseFields = {
  exportId: OperatorXlsxExportIdSchema,
  createdAt: IsoInstantSchema,
  artifact: ArtifactRefSchema,
} as const;

const OperatorXlsxExportEvidenceV3Fields = {
  ...OperatorXlsxExportEvidenceBaseFields,
  workbookVersion: z.literal(3),
  requestedBy: ActorIdSchema,
} as const;

const OperatorXlsxSearchExportEvidenceFields = {
  selection: OperatorXlsxSearchSelectionSchema,
  workbook: z.strictObject({
    sheetNames: z.tuple([z.literal("Read Me"), z.literal("Runs")]),
    rowCount: NonNegativeIntSchema,
  }),
  download: operatorXlsxDownloadEvidenceSchema(OperatorXlsxSearchFileNameSchema),
} as const;

function validateDownload(
  evidence: Readonly<{
    workbook: Readonly<{ rowCount: number }>;
    artifact: Readonly<{ mediaType: string; bytes: number; sha256: string }>;
    download: Readonly<{
      mediaType: string;
      byteLength: number;
      sha256: string;
      filename: string;
      contentDisposition: string;
    }>;
  }>,
  expectedRows: number,
  context: z.RefinementCtx,
): void {
  if (evidence.workbook.rowCount !== expectedRows) {
    context.addIssue({
      code: "custom",
      path: ["workbook", "rowCount"],
      message: "operator XLSX evidence row count must equal the selected snapshot total",
    });
  }
  if (evidence.artifact.mediaType !== evidence.download.mediaType
    || evidence.artifact.bytes !== evidence.download.byteLength
    || evidence.artifact.sha256 !== evidence.download.sha256) {
    context.addIssue({
      code: "custom",
      path: ["download"],
      message: "operator XLSX download evidence must exactly match the content-addressed artifact",
    });
  }
  if (evidence.download.contentDisposition !== `attachment; filename="${evidence.download.filename}"`) {
    context.addIssue({
      code: "custom",
      path: ["download", "contentDisposition"],
      message: "operator XLSX content disposition must name its exact persisted filename",
    });
  }
}

const OperatorXlsxSearchExportEvidenceV3Schema = z.strictObject({
  ...OperatorXlsxExportEvidenceV3Fields,
  ...OperatorXlsxSearchExportEvidenceFields,
}).superRefine((evidence, context) => {
  validateDownload(evidence, evidence.selection.snapshot.totalMatches, context);
  const expectedFilename = `hr-run-search-${evidence.selection.snapshot.generatedAt.slice(0, 10)}`
    + `-g${String(evidence.selection.snapshot.authorityGeneration)}.xlsx`;
  if (evidence.download.filename !== expectedFilename) {
    context.addIssue({
      code: "custom",
      path: ["download", "filename"],
      message: "search XLSX filename must name its exact selected authority snapshot",
    });
  }
});

const OperatorXlsxActivityExportEvidenceFields = {
  selection: OperatorXlsxActivitySelectionSchema,
  workbook: z.strictObject({
    sheetNames: z.tuple([
      z.literal("Read Me"),
      z.literal("Summary"),
      z.literal("By Day"),
      z.literal("By Workflow"),
      z.literal("By Category"),
      z.literal("By Status"),
      z.literal("By Outcome"),
      z.literal("Failures"),
      z.literal("Ledger"),
    ]),
    rowCount: NonNegativeIntSchema,
  }),
  download: operatorXlsxDownloadEvidenceSchema(OperatorXlsxActivityFileNameSchema),
} as const;
const OperatorXlsxActivityExportEvidenceV3Schema = z.strictObject({
  ...OperatorXlsxExportEvidenceV3Fields,
  ...OperatorXlsxActivityExportEvidenceFields,
}).superRefine((evidence, context) => {
  validateDownload(evidence, evidence.selection.snapshot.totalRuns, context);
  const expectedFilename = `hr-activity-${evidence.selection.snapshot.from}_${evidence.selection.snapshot.to}.xlsx`;
  if (evidence.download.filename !== expectedFilename) {
    context.addIssue({
      code: "custom",
      path: ["download", "filename"],
      message: "Activity XLSX filename must name its exact selected date range",
    });
  }
});

export const OperatorXlsxExportEvidenceSchema = z.union([
  OperatorXlsxSearchExportEvidenceV3Schema,
  OperatorXlsxActivityExportEvidenceV3Schema,
]);
export type OperatorXlsxExportEvidence = z.infer<typeof OperatorXlsxExportEvidenceSchema>;
