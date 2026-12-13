import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema } from "../../../rules/identity/ids.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { UNAVAILABLE_WORKFLOW_ID, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { readStoredRunTitle, storedWorkflowView } from "./stored-run-read.js";
import { CROSS_DATE_SEARCH_MATCH_ORDER, CROSS_DATE_SEARCH_MAX_MATCH_RANK, CROSS_DATE_SEARCH_PAGE_LIMIT, CrossDateSearchResultSchema,
  CrossDateSearchStateFacetSchema, type CrossDateSearchPage, type CrossDateSearchQuery, type CrossDateSearchResult,
  SearchMetadataSchema, SearchCoverageSchema } from "../../../models/dashboard/search.js";

import type { CrossDateSearchQueryDeps } from "./search.js";
import { cursorRefusal, type CrossDateSearchCursorPayload } from "./search-tokens.js";

export interface CrossDateSearchAuthoritySnapshot {
  readonly authorityGeneration: number;
  readonly searchRuns: (input: unknown) => unknown;
  readonly displayTitle?: (run: RunRecord) => string;
  readonly getRun?: (runId: string) => RunRecord | undefined;
}

const RunSearchAuthorityPageSchema = z.strictObject({
  totalMatches: NonNegativeIntSchema,
  coverage: SearchCoverageSchema,
  rows: z.array(z.strictObject({
    record: RunRecordSchema,
    displayTitle: CrossDateSearchResultSchema.shape.displayTitle,
    metadata: SearchMetadataSchema,
    matchRank: z.number().int().min(0).max(CROSS_DATE_SEARCH_MAX_MATCH_RANK),
  })).max(CROSS_DATE_SEARCH_PAGE_LIMIT + 1),
}).superRefine((page, context) => {
  if (page.totalMatches < page.rows.length) {
    context.addIssue({
      code: "custom",
      path: ["totalMatches"],
      message: "authority search total cannot be smaller than its selected rows",
    });
  }
});

const PACIFIC_INSTANT_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function dateParts(formatter: Intl.DateTimeFormat, at: Date): Readonly<Record<string, string>> {
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return Object.freeze(parts);
}

function requireDatePart(parts: Readonly<Record<string, string>>, name: string): string {
  const value = parts[name];
  if (value === undefined) throw new Error(`Pacific date formatter omitted ${name}`);
  return value;
}

function pacificOffsetAt(epochMs: number): number {
  const parts = dateParts(PACIFIC_INSTANT_FORMATTER, new Date(epochMs));
  const projectedUtc = Date.UTC(
    Number(requireDatePart(parts, "year")),
    Number(requireDatePart(parts, "month")) - 1,
    Number(requireDatePart(parts, "day")),
    Number(requireDatePart(parts, "hour")),
    Number(requireDatePart(parts, "minute")),
    Number(requireDatePart(parts, "second")),
  );
  return projectedUtc - Math.floor(epochMs / 1_000) * 1_000;
}

function pacificMidnight(day: string): string {
  const utcCalendarMidnight = Date.parse(`${day}T00:00:00.000Z`);
  let candidate = utcCalendarMidnight - pacificOffsetAt(utcCalendarMidnight);
  candidate = utcCalendarMidnight - pacificOffsetAt(candidate);
  const instant = new Date(candidate);
  if (searchPartitionDay(instant) !== day) {
    throw new Error(`could not derive Pacific midnight for search day ${day}`);
  }
  return instant.toISOString();
}

function nextCalendarDay(day: string): string {
  const at = new Date(`${day}T00:00:00.000Z`);
  at.setUTCDate(at.getUTCDate() + 1);
  return at.toISOString().slice(0, 10);
}

function canonicalUtcInstant(instant: string): z.infer<typeof IsoInstantSchema> {
  return IsoInstantSchema.parse(new Date(Date.parse(instant)).toISOString());
}

export function servedDigest(
  previous: z.infer<typeof FingerprintSchema> | null,
  page: Pick<CrossDateSearchPage, "totalMatches" | "coverage"> & { results: readonly ServedRunProjection<CrossDateSearchResult>[] },
): z.infer<typeof FingerprintSchema> {
  return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify({
    previous,
    totalMatches: page.totalMatches,
    coverage: page.coverage,
    results: page.results,
  })).digest("hex"));
}

function matchOf(rank: number): CrossDateSearchResult["match"] {
  const match = CROSS_DATE_SEARCH_MATCH_ORDER[rank];
  if (match === undefined) throw new Error(`authority search returned unsupported match rank ${String(rank)}`);
  return match;
}

function stateOf(record: RunRecord): CrossDateSearchResult["state"] {
  return CrossDateSearchStateFacetSchema.parse(
    record.lifecycle.state === "terminal" ? record.lifecycle.outcome : record.lifecycle.state,
  );
}

function resultOf(deps: CrossDateSearchQueryDeps, row: z.infer<typeof RunSearchAuthorityPageSchema>["rows"][number],
  displayTitle: string | undefined, getRun: CrossDateSearchAuthoritySnapshot["getRun"]): ServedRunProjection<CrossDateSearchResult> {
  const { record, matchRank, metadata } = row;
  const descriptor = deps.descriptors.resolve(record.envelope.workflow);
  const enqueuedAt = canonicalUtcInstant(record.envelope.enqueuedAt);
  const systems = Object.keys(record.envelope.resolvedInstance)
    .map((system) => BrowserSystemIdSchema.parse(system))
    .sort((left, right) => left.localeCompare(right));
  const workflow = storedWorkflowView(() => descriptor, record.envelope.workflow);
  const title = workflow.state === "registered" ? displayTitle : readStoredRunTitle(workflow, record, () => record.envelope.runId);
  return serveRunProjection(CrossDateSearchResultSchema, {
    runId: record.envelope.runId,
    traceId: record.envelope.traceId,
    ...(title === undefined ? {} : { displayTitle: title }),
    workflowId: descriptor === undefined ? UNAVAILABLE_WORKFLOW_ID : record.envelope.workflow,
    registration: descriptor === undefined
      ? { state: "unregistered", reason: UNAVAILABLE_WORKFLOW_LABEL }
      : {
        state: "registered",
        label: descriptor.label,
        code: descriptor.code,
        categoryId: descriptor.category,
      },
    partitionDay: searchPartitionDay(new Date(enqueuedAt)),
    state: stateOf(record),
    shape: record.envelope.shape,
    dryRun: record.envelope.dryRun,
    priority: record.envelope.priority,
    systems,
    runNumber: record.runNumber === undefined
      ? { state: "absent", reason: "this historical run has no durable workflow ordinal" }
      : { state: "present", value: record.runNumber },
    retryOf: record.envelope.retryOf === undefined
      ? { state: "absent", reason: "this run is not a retry" }
      : { state: "present", value: record.envelope.retryOf },
    enqueuedAt,
    endedAt: record.lifecycle.state === "terminal"
      ? { state: "present", value: canonicalUtcInstant(record.lifecycle.endedAt) }
      : { state: "absent", reason: `run ${record.envelope.runId} is ${record.lifecycle.state}, not terminal` },
    match: matchOf(matchRank),
    metadata: workflow.state === "registered" ? metadata : { ...metadata, subject: { state: "unavailable", reason: "withheld" } },
  }, record, getRun);
}

function pageReader(deps: CrossDateSearchQueryDeps, snapshot: CrossDateSearchAuthoritySnapshot, query: CrossDateSearchQuery, limit: number) {
  const { day, ...facets } = query.facets;
  const sourceQuery = {
    q: query.q,
    scope: query.scope,
    ...(deps.registeredWorkflows === undefined ? {} : { registeredWorkflows: deps.registeredWorkflows }),
    facets: { ...facets, ...(day === undefined ? {} : {
      day: { startsAt: pacificMidnight(day), endsBefore: pacificMidnight(nextCalendarDay(day)) },
    }) },
  };
  const readRows = (after: CrossDateSearchCursorPayload["after"] | undefined, pages = 1) =>
    RunSearchAuthorityPageSchema.parse(snapshot.searchRuns({
      ...sourceQuery, limit: pages * limit + 1, ...(after === undefined ? {} : { after }),
    }));
  const projectPage = (authorityPage: ReturnType<typeof readRows>, offset = 0) => {
    const end = offset + limit;
    const visibleRows = authorityPage.rows.slice(offset, end);
    const lastVisible = visibleRows.at(-1);
    const hasLaterPage = authorityPage.rows.length > end;
    if (hasLaterPage && lastVisible === undefined) {
      throw new Error("authority search reported a later page without one visible cursor anchor");
    }
    return {
      totalMatches: authorityPage.totalMatches,
      coverage: authorityPage.coverage,
      results: visibleRows.map(row => resultOf(deps, row, snapshot.displayTitle?.(row.record) ?? row.displayTitle, snapshot.getRun)),
      next: lastVisible === undefined || !hasLaterPage ? undefined : {
        matchRank: lastVisible.matchRank,
        enqueuedAt: canonicalUtcInstant(lastVisible.record.envelope.enqueuedAt),
        runId: lastVisible.record.envelope.runId,
      },
    };
  };
  return { readRows, projectPage };
}

function replayPages({ readRows, projectPage }: ReturnType<typeof pageReader>, cursor: CrossDateSearchCursorPayload,
  authorityGeneration: number, limit: number) {
  let readAhead: { rows: ReturnType<typeof readRows>; offset: number } | undefined;
  let digest: z.infer<typeof FingerprintSchema> | null = null;
  let after: CrossDateSearchCursorPayload["after"] | undefined;
  const pagesPerRead = Math.floor(CROSS_DATE_SEARCH_PAGE_LIMIT / limit);
  for (let checked = 0; checked < cursor.served.pages;) {
    const count = Math.min(pagesPerRead, cursor.served.pages - checked);
    const includesNext = count < pagesPerRead;
    const rows = readRows(after, count + (includesNext ? 1 : 0));
    for (let index = 0; index < count; index += 1) {
      const served = projectPage(rows, index * limit);
      digest = servedDigest(digest, served);
      after = served.next;
      if (after === undefined) break;
    }
    if (after === undefined) break;
    checked += count;
    if (includesNext) readAhead = { rows, offset: count * limit };
  }
  if (digest !== cursor.served.digest || after === undefined
    || canonicalJsonStringify(after) !== canonicalJsonStringify(cursor.after)) {
    return cursorRefusal(
      `search cursor names authority generation ${String(cursor.authorityGeneration)}, but the current `
      + `snapshot is generation ${String(authorityGeneration)} and its earlier pages changed`,
    );
  }
  return readAhead;
}

export function readSearchPage(deps: CrossDateSearchQueryDeps, snapshot: CrossDateSearchAuthoritySnapshot,
  query: CrossDateSearchQuery, selection: { limit: number; cursor: CrossDateSearchCursorPayload | undefined; authorityGeneration: number }) {
  const { limit, cursor, authorityGeneration } = selection;
  const reader = pageReader(deps, snapshot, query, limit);
  const { readRows, projectPage } = reader;
  const readAhead = cursor !== undefined && cursor.served.generation !== authorityGeneration
    ? replayPages(reader, cursor, authorityGeneration, limit) : undefined;
  return readAhead === undefined ? projectPage(readRows(cursor?.after)) : projectPage(readAhead.rows, readAhead.offset);
}
