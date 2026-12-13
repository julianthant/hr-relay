import {
  ActivityReportSelectionSchema, ActivityReportWireSchema, type ActivityReportSelection,
} from "../../../models/dashboard/activity.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { ActorIdSchema, FingerprintSchema, type ActorId } from "../../../rules/identity/ids.js";
import {
  OPERATOR_XLSX_MEDIA_TYPE,
  OperatorXlsxExportEvidenceSchema,
  OperatorXlsxExportIdSchema,
  OperatorXlsxExportRequestSchema,
  OperatorXlsxActivityDocumentSchema,
  OperatorXlsxSearchSelectionSchema,
  type OperatorXlsxExportEvidence,
  type OperatorXlsxSearchDocument,
  type OperatorXlsxWorkbookDocument,
} from "../../../models/dashboard/xlsx-export.js";
import {
  CROSS_DATE_SEARCH_ORDER,
  CrossDateSearchPageSchema,
  CrossDateSearchQuerySchema,
  compareCrossDateSearchResults,
  type CrossDateSearchResult,
} from "../../../models/dashboard/search.js";
import type { OperatorXlsxExportRepository } from "../../storage/sqlite/authority-repositories.js";
import type { CrossDateSearchQueryService } from "../queries/search.js";
import { composeOperatorXlsxWorkbook } from "./operator-xlsx-workbook.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";

const OPERATOR_XLSX_MAX_ROWS = 5_000;

interface OperatorXlsxDownload {
  readonly evidence: OperatorXlsxExportEvidence;
  readonly filename: string;
  readonly mediaType: typeof OPERATOR_XLSX_MEDIA_TYPE;
  readonly contentDisposition: string;
  readonly bytes: Buffer;
}

export interface OperatorXlsxExportService {
  export(requestedBy: ActorId, input: unknown): Promise<OperatorXlsxDownload>;
}

interface OperatorXlsxExportMainDependencies {
  readonly clock: Clock;
  readonly ids: Pick<IdFactory, "uuid">;
  readonly sourceIdentity: string;
  readonly artifacts: ContentAddressedArtifactWriter;
  readonly authority: OperatorXlsxExportRepository;
}

type ActivitySelection = Extract<ReturnType<typeof OperatorXlsxExportRequestSchema.parse>["selection"], { kind: "activity" }>;

type ActivityDocumentDependencies = {
  readonly activityReport: (from: string, to: string, token: string) => ActivityReportSelection | Promise<ActivityReportSelection>;
} | {
  readonly readActivityDocument: (selection: ActivitySelection) => Promise<ReturnType<typeof activityDocumentOf>>;
};

type SearchSelection = Extract<ReturnType<typeof OperatorXlsxExportRequestSchema.parse>["selection"], { kind: "search" }>;
interface SearchDocumentDependencies {
  readonly sourceIdentity: string;
  readonly search: CrossDateSearchQueryService;
  readonly withSearchSnapshot: <Result>(read: () => Result) => Result;
}

export type OperatorXlsxExportServiceDependencies = OperatorXlsxExportMainDependencies & ActivityDocumentDependencies & (SearchDocumentDependencies | {
  readonly readSearchDocument: (selection: SearchSelection) => Promise<ReturnType<typeof collectSearchDocument>>;
});

async function materialize(stream: Readable, expectedBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error("operator XLSX artifact emitted a non-byte chunk");
    byteLength += chunk.byteLength;
    if (!Number.isSafeInteger(byteLength) || byteLength > expectedBytes) {
      throw new Error(`operator XLSX artifact exceeded its recorded ${String(expectedBytes)} bytes`);
    }
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `operator XLSX artifact emitted ${String(bytes.byteLength)} bytes but recorded ${String(expectedBytes)}`,
    );
  }
  return bytes;
}

function assertSnapshot(
  pageInput: unknown,
  expected: Readonly<{ generatedAt: string; authorityGeneration: number; order: typeof CROSS_DATE_SEARCH_ORDER }>,
) {
  const page = CrossDateSearchPageSchema.parse(pageInput);
  if (page.generatedAt!==expected.generatedAt)throw new Error("operator-export-generation-time-mismatch");
  if (page.snapshot.authorityGeneration !== expected.authorityGeneration) {
    throw new Error(
      `operator XLSX search selection names authority generation ${String(expected.authorityGeneration)}, `
      + `but the export read generation ${String(page.snapshot.authorityGeneration)}`,
    );
  }
  return page;
}

export function collectSearchDocument(
  deps: SearchDocumentDependencies,
  selection: SearchSelection,
) {
  return deps.withSearchSnapshot(() => {
    const pages = collectSearchDocumentChunks(deps, selection);
    for (;;) {
      const step = pages.next();
      if (step.done) return step.value;
    }
  });
}

function assertContinuationPage(first: ReturnType<typeof assertSnapshot>, page: ReturnType<typeof assertSnapshot>) {
  if (canonicalJsonStringify(page.coverage)!==canonicalJsonStringify(first.coverage)||page.generatedAt!==first.generatedAt||page.snapshot.token!==first.snapshot.token)throw new Error("operator-export-page-identity-mismatch");
  if (page.totalMatches !== first.totalMatches) {
    throw new Error(
      `operator XLSX search total moved from ${String(first.totalMatches)} to ${String(page.totalMatches)} `
      + "inside one authority selection",
    );
  }
}

export function* collectSearchDocumentChunks(
  deps: Pick<SearchDocumentDependencies, "search" | "sourceIdentity">,
  selection: SearchSelection,
): Generator<void, OperatorXlsxSearchDocument, void> {
  const query = CrossDateSearchQuerySchema.omit({ cursor: true }).parse(selection.query);
  const first = assertSnapshot(
    deps.search.searchSelected(query, selection.snapshot.token),
    selection.snapshot,
  );
  if (first.totalMatches > OPERATOR_XLSX_MAX_ROWS) {
    throw new Error(
      `operator XLSX search selection contains ${String(first.totalMatches)} runs; `
      + `the export limit is ${String(OPERATOR_XLSX_MAX_ROWS)}`,
    );
  }

  const results: CrossDateSearchResult[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let page = first;
  const check = dashboardReadSlice();
  for (;;) {
    yield* appendPage(page, results, seen, check);
    if (results.length > first.totalMatches) throw new Error("operator XLSX search pages exceed the selected snapshot total");
    if (page.nextCursor.state !== "present") break;
    yield;
    if (cursors.has(page.nextCursor.value)) {
      throw new Error("operator XLSX search authority repeated a continuation cursor");
    }
    cursors.add(page.nextCursor.value);
    page = assertSnapshot(
      deps.search.search({ ...query, cursor: page.nextCursor.value }),
      selection.snapshot,
    );
    assertContinuationPage(first, page);
  }
  if (results.length !== first.totalMatches) {
    throw new Error(
      `operator XLSX search pages contain ${String(results.length)} runs but the snapshot totals `
      + String(first.totalMatches),
    );
  }
  return searchDocument(first, query, results, deps.sourceIdentity);
}

function searchDocument(first: ReturnType<typeof assertSnapshot>, query: SearchSelection["query"], results: CrossDateSearchResult[],
  sourceIdentity: SearchDocumentDependencies["sourceIdentity"]) {
  return {
    selection: OperatorXlsxSearchSelectionSchema.parse({
      kind: "search",
      query,
      snapshot: {
        generatedAt: first.generatedAt,
        sourceIdentity: FingerprintSchema.parse(sourceIdentity),
        authorityGeneration: first.snapshot.authorityGeneration,
        order: first.snapshot.order,
        totalMatches: first.totalMatches,
        coverage: first.coverage,
      },
    }),
    results,
  };
}

function* appendPage(page: ReturnType<typeof assertSnapshot>, results: CrossDateSearchResult[], seen: Set<string>, check: ReturnType<typeof dashboardReadSlice>) {
  for (const result of page.results) {
    if (seen.has(result.runId)) throw new Error(`search workbook repeats run ${result.runId}`);
    const previous = results.at(-1);
    if (previous !== undefined && compareCrossDateSearchResults(previous, result) > 0) {
      throw new Error(`search workbook rows are not ordered by ${CROSS_DATE_SEARCH_ORDER}`);
    }
    seen.add(result.runId);
    results.push(result);
    yield* check();
  }
}

export function activityDocumentOf(sourceIdentity: string, selected: unknown, selection: ActivitySelection) {
  const selectedReport = ActivityReportSelectionSchema.parse(selected);
  if(selectedReport.snapshot.token!==selection.snapshotToken)throw new Error("activity-export-selection-identity-mismatch");
  const report = ActivityReportWireSchema.parse(Object.fromEntries(Object.entries(selectedReport).filter(([key])=>key!=="snapshot")));
  return OperatorXlsxActivityDocumentSchema.parse({
    selection: {
      kind: "activity",
      snapshot: {
        from: report.from,
        to: report.to,
        generatedAt: report.generatedAt,
        sourceIdentity: FingerprintSchema.parse(sourceIdentity),
        totalRuns: report.totalRuns,
        authorityGeneration:selectedReport.snapshot.authorityGeneration,
        reportDigest:selectedReport.snapshot.reportDigest,
      },
    },
    report,
  });
}

function filenameOf(document: OperatorXlsxWorkbookDocument): string {
  return document.selection.kind === "search"
    ? `hr-run-search-${document.selection.snapshot.generatedAt.slice(0, 10)}`
      + `-g${String(document.selection.snapshot.authorityGeneration)}.xlsx`
    : `hr-activity-${document.selection.snapshot.from}_${document.selection.snapshot.to}.xlsx`;
}

function verifyDownload(evidence: OperatorXlsxExportEvidence, bytes: Buffer): void {
  if (bytes.byteLength !== evidence.download.byteLength) {
    throw new Error(`operator XLSX response size disagrees with export ${evidence.exportId}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== evidence.download.sha256) {
    throw new Error(`operator XLSX response digest disagrees with export ${evidence.exportId}`);
  }
  if (evidence.download.mediaType !== OPERATOR_XLSX_MEDIA_TYPE) {
    throw new Error(`operator XLSX response media type disagrees with export ${evidence.exportId}`);
  }
}

interface ExportContent {
  exportId: ReturnType<typeof OperatorXlsxExportIdSchema.parse>;
  requestedBy: ActorId;
  document: OperatorXlsxWorkbookDocument;
  workbook: Awaited<ReturnType<typeof composeOperatorXlsxWorkbook>>;
}

async function storeExport(deps: OperatorXlsxExportServiceDependencies, content: ExportContent,
  registration: ReturnType<OperatorXlsxExportRepository["register"]>): Promise<OperatorXlsxDownload> {
  const { exportId, requestedBy, document, workbook } = content;
  const artifact = await deps.artifacts.put(workbook.bytes, { mediaType: workbook.mediaType });
  const storedBytes = await materialize(await deps.artifacts.open(artifact), artifact.bytes);
  if (!storedBytes.equals(workbook.bytes)) {
    throw new Error(`content-addressed artifact ${artifact.id} does not contain the composed operator XLSX bytes`);
  }
  const filename = filenameOf(document);
  const contentDisposition = `attachment; filename="${filename}"`;
  const evidence = OperatorXlsxExportEvidenceSchema.parse({
    exportId,
    workbookVersion: 3,
    requestedBy,
    createdAt: registration.createdAt,
    selection: document.selection,
    workbook: {
      sheetNames: workbook.sheetNames,
      rowCount: "results" in document
        ? document.results.length
        : document.report.totalRuns,
    },
    artifact,
    download: {
      filename,
      mediaType: workbook.mediaType,
      contentDisposition,
      byteLength: storedBytes.byteLength,
      sha256: createHash("sha256").update(storedBytes).digest("hex"),
    },
  });
  verifyDownload(evidence, storedBytes);
  const persisted = deps.authority.insert(evidence).record;
  if (canonicalJsonStringify(persisted) !== canonicalJsonStringify(evidence)
    || canonicalJsonStringify(deps.authority.get(exportId)) !== canonicalJsonStringify(evidence)) {
    throw new Error("generated-export-settlement-readback-conflict");
  }
  verifyDownload(persisted, storedBytes);
  return Object.freeze({
    evidence: persisted,
    filename: persisted.download.filename,
    mediaType: persisted.download.mediaType,
    contentDisposition: persisted.download.contentDisposition,
    bytes: storedBytes,
  });
}

function registerExport(deps: OperatorXlsxExportServiceDependencies, content: ExportContent,
  request: ReturnType<typeof OperatorXlsxExportRequestSchema.parse>, previous: ReturnType<OperatorXlsxExportRepository["getFile"]>) {
  const { exportId, requestedBy, workbook } = content;
  return deps.authority.register({ exportId, request, requestedBy,
    requestedAt: previous?.registration?.requestedAt ?? deps.clock.now().toISOString(),
    contentSha256: createHash("sha256").update(workbook.bytes).digest("hex"),
  });
}

export function createOperatorXlsxExportService(
  deps: OperatorXlsxExportServiceDependencies,
): OperatorXlsxExportService {
  const sourceIdentity = FingerprintSchema.parse(deps.sourceIdentity);
  return Object.freeze({
    async export(requestedByInput: ActorId, input: unknown): Promise<OperatorXlsxDownload> {
      const requestedBy = ActorIdSchema.parse(requestedByInput);
      const request = OperatorXlsxExportRequestSchema.parse(input);

      const document = request.selection.kind === "search"
        ? "readSearchDocument" in deps
          ? await deps.readSearchDocument(request.selection)
          : collectSearchDocument({ ...deps, sourceIdentity }, request.selection)
        : "readActivityDocument" in deps
          ? await deps.readActivityDocument(request.selection)
          : activityDocumentOf(sourceIdentity, await deps.activityReport(request.selection.from, request.selection.to, request.selection.snapshotToken), request.selection);
      const workbook = await composeOperatorXlsxWorkbook(document);
      const exportId = OperatorXlsxExportIdSchema.parse(deps.ids.uuid());
      const previous = deps.authority.getFile(exportId);
      if (previous !== undefined) {
        if (previous.registration?.requestedBy !== requestedBy
          || canonicalJsonStringify(previous.exportRequest) !== canonicalJsonStringify(request)) {
          throw new Error("generated-export-registration-divergent");
        }
        const completed = deps.authority.get(exportId);
        if (completed !== undefined) {
          if (completed.selection.snapshot.sourceIdentity !== sourceIdentity) throw new Error("generated-export-source-conflict");
          const bytes = await materialize(await deps.artifacts.open(completed.artifact), completed.artifact.bytes);
          verifyDownload(completed, bytes);
          if (!bytes.equals(workbook.bytes) || canonicalJsonStringify(completed.selection) !== canonicalJsonStringify(document.selection)) {
            throw new Error("generated-export-content-divergent");
          }
          return Object.freeze({ evidence: completed, filename: completed.download.filename,
            mediaType: completed.download.mediaType, contentDisposition: completed.download.contentDisposition, bytes });
        }
      }
      const content = { exportId, requestedBy, document, workbook };
      const registration = registerExport(deps, content, request, previous);
      try {
        return await storeExport(deps, content, registration);
      } catch (error) {
        const current = deps.authority.getFile(exportId);
        if (current !== undefined && current.exportEvidenceJson === null) deps.authority.fail(exportId, registration.version);
        throw error;
      }
    },
  });
}
