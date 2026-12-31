import { ActivitySnapshotTokenSchema, ActivityReportWireSchema } from "./activity.js";
import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema } from "../../rules/identity/ids.js";
import {
  CROSS_DATE_SEARCH_ORDER, compareCrossDateSearchResults, CrossDateSearchQuerySchema, CrossDateSearchResultSchema,
  CrossDateSearchSnapshotTokenSchema, SearchCoverageSchema,
} from "./search.js";

export const OPERATOR_XLSX_MEDIA_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const;

export const OperatorXlsxSearchSelectionSchema = z.strictObject({
  kind: z.literal("search"),
  query: CrossDateSearchQuerySchema.omit({ cursor: true }),
  snapshot: z.strictObject({
    generatedAt: IsoInstantSchema,
    sourceIdentity: FingerprintSchema,
    authorityGeneration: NonNegativeIntSchema,
    order: z.literal(CROSS_DATE_SEARCH_ORDER),
    totalMatches: NonNegativeIntSchema,
    coverage: SearchCoverageSchema,
  }),
});

export const OperatorXlsxSearchDocumentSchema = z.strictObject({
  selection: OperatorXlsxSearchSelectionSchema,
  results: z.array(CrossDateSearchResultSchema),
}).superRefine((document, context) => {
  if (document.results.length !== document.selection.snapshot.totalMatches) {
    context.addIssue({
      code: "custom",
      path: ["results"],
      message: "search workbook rows must exactly cover the selected snapshot total",
    });
  }
  const seen = new Set<string>();
  for (const [index, result] of document.results.entries()) {
    if (seen.has(result.runId)) {
      context.addIssue({
        code: "custom",
        path: ["results", index, "runId"],
        message: `search workbook repeats run ${result.runId}`,
      });
    }
    seen.add(result.runId);
    const previous = document.results[index - 1];
    if (previous !== undefined && compareCrossDateSearchResults(previous, result) > 0) {
      context.addIssue({
        code: "custom",
        path: ["results", index],
        message: `search workbook rows are not ordered by ${CROSS_DATE_SEARCH_ORDER}`,
      });
    }
  }
});

export type OperatorXlsxSearchDocument = z.infer<typeof OperatorXlsxSearchDocumentSchema>;

export const OperatorXlsxActivitySelectionSchema = z.strictObject({
  kind: z.literal("activity"),
  snapshot: z.strictObject({
    from: z.iso.date(),
    to: z.iso.date(),
    generatedAt: IsoInstantSchema,
    sourceIdentity: FingerprintSchema,
    totalRuns: NonNegativeIntSchema,
    authorityGeneration: NonNegativeIntSchema,
    reportDigest: FingerprintSchema,
  }).refine(
    (snapshot) => snapshot.from <= snapshot.to,
    { path: ["from"], message: "an Activity XLSX selection starts on or before it ends" },
  ),
});

export const OperatorXlsxActivityDocumentSchema = z.strictObject({
  selection: OperatorXlsxActivitySelectionSchema,
  report: ActivityReportWireSchema,
}).superRefine((document, context) => {
  const { snapshot } = document.selection;
  if (document.report.from !== snapshot.from || document.report.to !== snapshot.to
    || document.report.generatedAt !== snapshot.generatedAt
    || document.report.totalRuns !== snapshot.totalRuns) {
    context.addIssue({
      code: "custom",
      path: ["report"],
      message: "Activity workbook report must belong to its exact selected date snapshot",
    });
  }
});
export type OperatorXlsxActivityDocument = z.infer<typeof OperatorXlsxActivityDocumentSchema>;

export const OperatorXlsxWorkbookDocumentSchema = z.union([
  OperatorXlsxSearchDocumentSchema,
  OperatorXlsxActivityDocumentSchema,
]);
export type OperatorXlsxWorkbookDocument = z.infer<typeof OperatorXlsxWorkbookDocumentSchema>;

export const OperatorXlsxExportIdSchema = z.string().uuid().brand<"OperatorXlsxExportId">();

const OperatorXlsxSearchExportRequestSelectionSchema = z.strictObject({
    kind: z.literal("search"),
    query: CrossDateSearchQuerySchema.omit({ cursor: true }),
    snapshot: z.strictObject({
      generatedAt: IsoInstantSchema,
      authorityGeneration: NonNegativeIntSchema,
      order: z.literal(CROSS_DATE_SEARCH_ORDER),
      token: CrossDateSearchSnapshotTokenSchema,
    }),
});

export const OperatorXlsxActivityExportRequestSelectionSchema = z.strictObject({
  kind: z.literal("activity"),
  from: z.iso.date(),
  to: z.iso.date(),
  snapshotToken: ActivitySnapshotTokenSchema,
}).refine(
  (selection) => selection.from <= selection.to,
  { path: ["from"], message: "an Activity XLSX selection starts on or before it ends" },
);

export const OperatorXlsxExportRequestSchema = z.strictObject({
  requestVersion: z.literal(3),
  selection: z.union([
    OperatorXlsxSearchExportRequestSelectionSchema,
    OperatorXlsxActivityExportRequestSelectionSchema,
  ]),
});
export type OperatorXlsxExportRequest = z.infer<typeof OperatorXlsxExportRequestSchema>;

export const OperatorXlsxFileNameSchema = z.union([
  z.string().regex(/^hr-run-search-\d{4}-\d{2}-\d{2}-g\d+\.xlsx$/u),
  z.string().regex(/^hr-activity-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.xlsx$/u),
]);
export function operatorXlsxSearchCaveats(document: OperatorXlsxSearchDocument): readonly string[] {
  return Object.freeze([
    "This workbook is a snapshot of non-archived run authority for the exact cross-date search selection recorded with the export.",
    `The bounded metadata selection includes every supported workflow and run shape; this snapshot contains ${String(document.results.length)} row${document.results.length === 1 ? "" : "s"}.`,
    `Coverage: ${String(document.selection.snapshot.coverage.subjectUnavailable)} matching runs lack searchable subjects; ${String(document.selection.snapshot.coverage.actorUnavailable)} lack recorded actors.`,
    "Complete collected person, actor, run, trace and retry identifiers are included. Missing source values carry their recorded reason.",
    "Search text and filters are retained in both export evidence and workbook cells.",
    "Rows retain the authority order: match strength, enqueue instant descending, then run id ascending. The final run-id tie-break is displayed.",
    "Every instant is a typed spreadsheet date displayed in UTC; partition days remain Pacific calendar dates from the search authority.",
  ]);
}

export function operatorXlsxActivityCaveats(document: OperatorXlsxActivityDocument): readonly string[] {
  const { report } = document;
  const openRunStatement = report.inFlightRuns === 1
    ? "1 run is still open in this range."
    : `${String(report.inFlightRuns)} runs are still open in this range.`;
  return Object.freeze([
    `This workbook covers runs that started between ${report.from} and ${report.to} inclusive. Both bounds are recorded in this file; no default or latest range is used.`,
    "Error rate counts only terminal runs. Open work is excluded from that denominator and retained in its own status counts.",
    `${openRunStatement} Open work contributes only to the workbook totals and buckets that explicitly name it.`,
    "Run totals come from the same validated summary snapshot served by Activity. Archived runs are excluded by that authority before this workbook is composed.",
    "Finished-run warning counts come from evidence receipts. A missing derived receipt remains warnings unread instead of being reported as clean.",
    "Read back or operator-confirmed counts completions with either kind of receipt evidence and no warnings.",
    "The served Activity report carries sampled run identifiers for interactive drill-down. This XLSX includes each supplied sample and the longest-run identifier.",
    "The Ledger sheet is a second authority: it counts what was filed in HR systems and is not derived from run totals. Ledger entries can outlive archived runs.",
    "Every day is a typed spreadsheet date. Duration values are typed milliseconds, and absent medians or longest durations retain their served reason instead of becoming zero.",
  ]);
}
