import { normalizeXlsxArchiveTimestamps } from "./operator-xlsx-archive.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import writeXlsxFile, { type Cell, type Sheet } from "write-excel-file/node";
import {
  OPERATOR_XLSX_MEDIA_TYPE,
  OperatorXlsxWorkbookDocumentSchema,
  operatorXlsxActivityCaveats,
  operatorXlsxSearchCaveats,
} from "../../../models/dashboard/xlsx-export.js";
import { activityErrorRatePercent } from "../../../rules/activity/activity-stats.js";
import { ACTIVITY_CLEAN_COMPLETION_LABEL } from "../../../models/dashboard/activity-totals.js";
import type {
  OperatorXlsxActivityDocument,
  OperatorXlsxSearchDocument,
} from "../../../models/dashboard/xlsx-export.js";

export { OPERATOR_XLSX_MEDIA_TYPE } from "../../../models/dashboard/xlsx-export.js";

export const OPERATOR_XLSX_SEARCH_COLUMNS = Object.freeze([
  "Run number", "Workflow", "Workflow code", "Category", "Partition day", "State", "Shape", "Dry run", "Priority", "Systems", "Enqueued at", "Ended at", "End note", "Retry", "Match field", "Match strength",
  "Version", "Failure code", "Subject coverage", "Actor coverage", "Receipt", "Failure", "Diagnostic", "Run id", "Trace id", "Subject", "Actor",
  "Workflow id", "Registration state", "Registration reason", "Run number state", "Ended at state", "Retry state", "Subject state", "Actor state",
] as const);

export const OPERATOR_XLSX_ACTIVITY_SHEETS = Object.freeze([
  "Read Me", "Summary", "By Day", "By Workflow", "By Category", "By Status", "By Outcome", "Failures", "Ledger",
] as const);

const HEADER_STYLE = Object.freeze({
  fontWeight: "bold" as const,
  textColor: "#FFFFFF",
  backgroundColor: "#1F4E78",
  alignVertical: "center" as const,
  height: 24,
  wrap: true,
  bottomBorderStyle: "thin" as const,
  bottomBorderColor: "#B4C7E7",
});

const LABEL_STYLE = Object.freeze({
  fontWeight: "bold" as const,
  textColor: "#1F2937",
  backgroundColor: "#D9EAF7",
  alignVertical: "top" as const,
});

const BODY_STYLE = Object.freeze({
  alignVertical: "top" as const,
  bottomBorderStyle: "thin" as const,
  bottomBorderColor: "#D9E2F3",
});

const TALL_WRAPPED_BODY_STYLE = Object.freeze({
  ...BODY_STYLE,
  wrap: true,
  height: 36,
});

function cell(value: string | number | boolean | Date | undefined, style = BODY_STYLE): Cell {
  return value === undefined ? null : { value, ...style };
}

function headerRow(columns: readonly string[]): Cell[] {
  return columns.map((value) => ({ value, ...HEADER_STYLE }));
}

function typedDate(value: string, format: string): Cell {
  return { value: new Date(value), type: Date, format, ...BODY_STYLE };
}

function searchReadMeSheet(document: OperatorXlsxSearchDocument): Sheet<Buffer> {
  const metadata: readonly (readonly [string, Cell])[] = [
    ["Workbook", cell("HR automation run search export")],
    ["Source", cell("Non-archived run authority")],
    ["Selection", cell("Cross-date search")],
    ["Search query", cell(document.selection.query.q)],
    ["Search filters", cell(canonicalJsonStringify(document.selection.query.facets))],
    ["Complete selection", cell(canonicalJsonStringify(document.selection))],
    ["Snapshot generated at", typedDate(document.selection.snapshot.generatedAt, "yyyy-mm-dd hh:mm:ss")],
    ["Authority generation", cell(document.selection.snapshot.authorityGeneration)],
    ["Authority order", cell(document.selection.snapshot.order)],
    ["Rows", cell(document.results.length)],
  ];
  return {
    sheet: "Read Me",
    showGridLines: false,
    columns: [{ width: 26 }, { width: 112 }],
    data: [
      [
        { value: "Read this before using the numbers", columnSpan: 2, fontSize: 16, fontWeight: "bold", textColor: "#FFFFFF", backgroundColor: "#17365D", height: 30 },
        null,
      ],
      ...metadata.map(([label, value]) => [
        { value: label, ...LABEL_STYLE },
        value === null ? null : { ...value, wrap: true },
      ]),
      [null, null],
      [
        { value: "Caveats", columnSpan: 2, fontWeight: "bold", textColor: "#7F6000", backgroundColor: "#FFF2CC", height: 24 },
        null,
      ],
      ...operatorXlsxSearchCaveats(document).map((caveat) => [
        { value: "Important", ...LABEL_STYLE },
        { value: caveat, ...BODY_STYLE, wrap: true },
      ]),
    ],
  };
}

function searchRow(result: OperatorXlsxSearchDocument["results"][number]): Cell[] {
  return [
    cell(
      result.runNumber.state === "present" ? result.runNumber.value : result.runNumber.reason,
      result.runNumber.state === "absent" ? TALL_WRAPPED_BODY_STYLE : BODY_STYLE,
    ),
    cell(result.registration.state==="registered"?result.registration.label:""),
    cell(result.registration.state==="registered"?result.registration.code:""),
    cell(result.registration.state==="registered"?result.registration.categoryId:""),
    typedDate(`${result.partitionDay}T00:00:00.000Z`, "yyyy-mm-dd"),
    cell(result.state),
    cell(result.shape),
    cell(result.dryRun),
    cell(result.priority),
    cell(result.systems.join(", ")),
    typedDate(result.enqueuedAt, "yyyy-mm-dd hh:mm:ss"),
    result.endedAt.state === "present"
      ? typedDate(result.endedAt.value, "yyyy-mm-dd hh:mm:ss")
      : cell(undefined),
    cell(result.endedAt.state === "absent" ? result.endedAt.reason : ""),
    cell(result.retryOf.state === "present" ? result.retryOf.value : result.retryOf.reason),
    cell(result.match.field),
    cell(result.match.strength),
    cell(result.metadata.version),cell(result.metadata.failureCode??""),
    cell(result.metadata.subject.state==="available"?"Available":result.metadata.subject.reason),
    cell(result.metadata.actor.state==="available"?"Available":result.metadata.actor.reason),
    cell(result.metadata.evidence.receipt),cell(result.metadata.evidence.failure),cell(result.metadata.evidence.diagnostic),
    cell(result.runId),cell(result.traceId),
    cell(result.metadata.subject.state === "available" ? result.metadata.subject.value : `Unavailable: ${result.metadata.subject.reason}`),
    cell(result.metadata.actor.state === "available" ? result.metadata.actor.value : `Unavailable: ${result.metadata.actor.reason}`),
    cell(result.workflowId),cell(result.registration.state),
    cell(result.registration.state === "unregistered" ? result.registration.reason : ""),
    cell(result.runNumber.state),cell(result.endedAt.state),cell(result.retryOf.state),
    cell(result.metadata.subject.state),cell(result.metadata.actor.state),
  ];
}

function runsSheet(document: OperatorXlsxSearchDocument): Sheet<Buffer> {
  return {
    sheet: "Runs",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [
      { width: 32 }, { width: 20 }, { width: 15 }, { width: 16 },
      { width: 15 }, { width: 16 }, { width: 12 }, { width: 10 },
      { width: 14 }, { width: 32 }, { width: 23 }, { width: 23 },
      { width: 42 }, { width: 34 }, { width: 14 }, { width: 16 },
      {width:10},{width:25},{width:30},{width:30},{width:12},{width:12},{width:12},
      {width:40},{width:40},{width:40},{width:32},
      ...Array.from({ length: 8 }, () => ({ width: 32 })),
    ],
    data: [
      headerRow(OPERATOR_XLSX_SEARCH_COLUMNS),
      ...document.results.map(searchRow),
    ],
  };
}

function activityReadMeSheet(document: OperatorXlsxActivityDocument): Sheet<Buffer> {
  const { report } = document;
  const metadata: readonly (readonly [string, Cell])[] = [
    ["Workbook", cell("HR automation Activity export")],
    ["Source", cell("The served Activity report: one run/queue projection plus its explicitly named write-ledger authority")],
    ["Selection", cell(`${report.from} through ${report.to}, inclusive`)],
    ["Snapshot generated at", typedDate(report.generatedAt, "yyyy-mm-dd hh:mm:ss")],
    ["Runs", cell(report.totalRuns)],
  ];
  return {
    sheet: "Read Me",
    showGridLines: false,
    columns: [{ width: 26 }, { width: 112 }],
    data: [
      [
        { value: "Read this before using the numbers", columnSpan: 2, fontSize: 16, fontWeight: "bold", textColor: "#FFFFFF", backgroundColor: "#17365D", height: 30 },
        null,
      ],
      ...metadata.map(([label, value]) => [
        { value: label, ...LABEL_STYLE },
        value === null ? null : { ...value, wrap: true },
      ]),
      [null, null],
      [
        { value: "Caveats", columnSpan: 2, fontWeight: "bold", textColor: "#7F6000", backgroundColor: "#FFF2CC", height: 24 },
        null,
      ],
      ...operatorXlsxActivityCaveats(document).map((caveat) => [
        { value: "Important", ...LABEL_STYLE },
        { value: caveat, ...BODY_STYLE, wrap: true },
      ]),
    ],
  };
}

function numericCell(value: number | undefined, format = "#,##0"): Cell {
  return value === undefined ? null : { value, type: Number, format, ...BODY_STYLE };
}

function summarySheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  const median = report.durations.medianMs;
  const longest = report.durations.longestMs;
  return {
    sheet: "Summary",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 36 }, { width: 18 }, { width: 16 }, { width: 72 }],
    data: [
      headerRow(["Metric", "Value", "Unit", "Note"]),
      [cell("Total runs"), numericCell(report.totalRuns), cell("runs"), cell("")],
      [cell("Distinct people"), numericCell(report.people.state==="present"?report.people.distinct:undefined),cell("people"),cell(report.people.state==="absent"?report.people.reason:"")],
      [cell("Person identity evidence rows"),numericCell(report.people.evidenceRows),cell("rows"),cell("")],
      [cell("Person identity unavailable rows"),numericCell(report.people.state==="absent"?report.people.unavailableRows:0),cell("rows"),cell("")],
      [cell("Terminal runs"), numericCell(report.terminalRuns), cell("runs"), cell("")],
      [cell("In-flight runs"), numericCell(report.inFlightRuns), cell("runs"), cell("")],
      [cell(ACTIVITY_CLEAN_COMPLETION_LABEL), numericCell(report.completion.readBack), cell("runs"), cell("")],
      [cell("Warnings"), numericCell(report.completion.warnings), cell("runs"), cell("")],
      [cell("Warnings unread"), numericCell(report.completion.warningsUnknown), cell("runs"), cell("")],
      [cell("Error rate"), numericCell(activityErrorRatePercent(report) / 100, "0.0%"), cell("terminal runs"), cell("")],
      [cell("Measured durations"), numericCell(report.durations.measuredRuns), cell("runs"), cell("")],
      [cell("Unmeasured durations"), numericCell(report.durations.unmeasuredRuns), cell("runs"), cell("")],
      [cell("Median duration"), numericCell(median.state === "present" ? median.value : undefined), cell("milliseconds"), cell(median.state === "absent" ? median.reason : "")],
      [cell("Longest duration"), numericCell(longest.state === "present" ? longest.value : undefined), cell("milliseconds"), cell(longest.state === "absent" ? longest.reason : longest.runId)],
      [cell("Total duration"), numericCell(report.durations.totalMs), cell("milliseconds"), cell("")],
    ],
  };
}

function byDaySheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "By Day",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 16 }, { width: 14 }],
    data: [
      headerRow(["Day", "Runs"]),
      ...report.days.map((day) => [typedDate(`${day.day}T00:00:00.000Z`, "yyyy-mm-dd"), numericCell(day.runs)]),
    ],
  };
}

function byWorkflowSheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "By Workflow",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [
      { width: 24 }, { width: 14 }, { width: 18 }, { width: 12 }, { width: 36 },
      { width: 14 }, { width: 16 }, { width: 12 }, { width: 14 }, { width: 12 },
      { width: 12 }, { width: 56 }, { width: 18 }, { width: 56 }, { width: 18 }, { width: 18 },
    ],
    data: [
      headerRow(["Workflow", "Code", "Category", "Runs", ACTIVITY_CLEAN_COMPLETION_LABEL, "Warnings", "Warnings unread",
        "Failed", "Cancelled", "Partial", "Open", "Registration note", "Needs attention",
        "Typical time: successful root mean (ms)", "Successful roots measured", "Successful roots unmeasured"]),
      ...report.workflows.map((workflow) => [
        cell(workflow.registration.state === "registered" ? workflow.registration.label : "Unavailable"),
        cell(workflow.registration.state === "registered" ? workflow.registration.code : ""),
        cell(workflow.registration.state === "registered" ? workflow.registration.categoryId : ""),
        numericCell(workflow.runs),
        numericCell(workflow.completion.readBack),
        numericCell(workflow.completion.warnings),
        numericCell(workflow.completion.warningsUnknown),
        numericCell(workflow.failed),
        numericCell(workflow.cancelled),
        numericCell(workflow.partial),
        numericCell(workflow.open),
        cell(workflow.registration.state === "unregistered" ? workflow.registration.reason : ""),
        numericCell(workflow.needsAttention),
        workflow.typicalTime.meanMs.state === "present" ? numericCell(workflow.typicalTime.meanMs.value) : cell(workflow.typicalTime.meanMs.reason),
        numericCell(workflow.typicalTime.measuredRuns),
        numericCell(workflow.typicalTime.unmeasuredRuns),
      ]),
    ],
  };
}

function byCategorySheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "By Category",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 24 }, { width: 14 }, { width: 64 }],
    data: [
      headerRow(["Category", "Runs", "Registration note"]),
      ...report.categories.map((entry) => [
        cell(entry.category.state === "registered" ? entry.category.categoryId : "Unavailable"),
        numericCell(entry.runs),
        cell(entry.category.state === "unregistered" ? entry.category.reason : ""),
      ]),
    ],
  };
}

function byStatusSheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "By Status",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 24 }, { width: 14 }, { width: 24 }],
    data: [
      headerRow(["Status", "Runs", "Sampled run identifiers"]),
      ...report.statuses.map((entry) => [cell(entry.status), numericCell(entry.runs), cell(entry.sample.join("\n"))]),
    ],
  };
}

function byOutcomeSheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "By Outcome",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 24 }, { width: 14 }],
    data: [
      headerRow(["Outcome", "Runs"]),
      ...report.outcomes.map((entry) => [cell(entry.outcome), numericCell(entry.runs)]),
    ],
  };
}

function failuresSheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "Failures",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 38 }, { width: 14 }, { width: 14 }, { width: 24 }, { width: 24 }, { width: 56 }, { width: 56 }],
    data: [
      headerRow(["Failure code", "Runs", "Transient", "Sampled run identifiers", "Workflow id", "Workflow label", "Reason"]),
      ...report.failures.map((entry) => [
        cell(entry.code), numericCell(entry.runs), numericCell(entry.transient), cell(entry.sample.join("\n")),
        cell(entry.workflowId), cell(entry.registration.state === "registered" ? entry.registration.label : entry.registration.reason), cell(entry.sentence),
      ]),
    ],
  };
}

function ledgerSheet(report: OperatorXlsxActivityDocument["report"]): Sheet<Buffer> {
  return {
    sheet: "Ledger",
    showGridLines: false,
    stickyRowsCount: 1,
    columns: [{ width: 24 }, { width: 50 }, { width: 16 }, { width: 14 }],
    data: [
      headerRow(["System", "Settlements including operator confirmations", "Production", "Test"]),
      ...report.ledger.systems.map((entry) => [
        cell(entry.system), numericCell(entry.entries), numericCell(entry.prod), numericCell(entry.test),
      ]),
    ],
  };
}

function activitySheets(document: OperatorXlsxActivityDocument): readonly Sheet<Buffer>[] {
  const { report } = document;
  return [activityReadMeSheet(document), summarySheet(report), byDaySheet(report), byWorkflowSheet(report),
    byCategorySheet(report), byStatusSheet(report), byOutcomeSheet(report), failuresSheet(report), ledgerSheet(report)];
}

export interface ComposedOperatorXlsxWorkbook {
  readonly mediaType: typeof OPERATOR_XLSX_MEDIA_TYPE;
  readonly sheetNames: readonly string[];
  readonly bytes: Buffer;
}

export async function composeOperatorXlsxWorkbook(input: unknown): Promise<ComposedOperatorXlsxWorkbook> {
  const document = OperatorXlsxWorkbookDocumentSchema.parse(input);
  const sheets = "results" in document
    ? [searchReadMeSheet(document), runsSheet(document)]
    : activitySheets(document);
  const output: unknown = await writeXlsxFile([...sheets]).toBuffer();
  if (!Buffer.isBuffer(output)) throw new Error("operator XLSX writer returned non-Buffer bytes");
  const bytes = normalizeXlsxArchiveTimestamps(output);
  return Object.freeze({
    mediaType: OPERATOR_XLSX_MEDIA_TYPE,
    sheetNames: Object.freeze(sheets.map((sheet) => sheet.sheet ?? "")),
    bytes,
  });
}
