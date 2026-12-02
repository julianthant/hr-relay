import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import {
  BrowserSystemIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  NonNegativeIntSchema,
  RunIdSchema,
} from "../../../rules/identity/ids.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { ReadLaneReadError } from "../../storage/sqlite/dashboard-read-host.js";
import { runResultCurrent } from "../../storage/sqlite/delegation-refresh.js";
import { resolveResultTitle, resolveSubjectTitle } from "../projections/run-subject-title.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { UNAVAILABLE_WORKFLOW_ID, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { readStoredRunTitle, storedWorkflowView } from "./stored-run-read.js";
import {
  CROSS_DATE_SEARCH_MATCH_ORDER,
  CROSS_DATE_SEARCH_MAX_MATCH_RANK,
  CROSS_DATE_SEARCH_PAGE_LIMIT,
  CROSS_DATE_SEARCH_ORDER,
  CrossDateSearchPageSchema,
  CrossDateSearchQuerySchema,
  CrossDateSearchResultSchema,
  CrossDateSearchSnapshotTokenSchema,
  CrossDateSearchStateFacetSchema,
  type CrossDateSearchPage,
  type CrossDateSearchQuery,
  type CrossDateSearchResult,
  SearchMetadataSchema, SearchCoverageSchema,
} from "../../../models/dashboard/search.js";

interface CrossDateSearchDescriptorView {
  readonly id: string;
  readonly label: string;
  readonly code: string;
  readonly category: string;
}

interface CrossDateSearchAuthoritySnapshot {
  readonly authorityGeneration: number;
  readonly searchRuns: (input: unknown) => unknown;
  readonly displayTitle?: (run: RunRecord) => string;
  readonly getRun?: (runId: string) => RunRecord | undefined;
}

export interface CrossDateSearchQueryDeps {
  readonly clock: Pick<Clock, "now">;
  readonly sourceIdentity: string;
  readonly cursorSigningKey: Uint8Array;
  readonly descriptors: {
    resolve(workflowId: string): CrossDateSearchDescriptorView | undefined;
  };
  /** Every workflow `descriptors` resolves; a stored row of any other workflow is never matched by its workflow ID or subject. */
  readonly registeredWorkflows?: readonly string[];
  readonly authority: {
    readSnapshot<Result>(read: (snapshot: CrossDateSearchAuthoritySnapshot) => Result): Result;
  };
}

export interface CrossDateSearchQueryService {
  search(input: unknown): CrossDateSearchPage;
  searchSelected(input: unknown, snapshotToken: unknown): CrossDateSearchPage;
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

const CrossDateSearchSelectionQuerySchema = CrossDateSearchQuerySchema.omit({ cursor: true });

const CrossDateSearchCursorPayloadSchema = z.strictObject({
  version: z.literal(1),
  queryHash: FingerprintSchema,
  sourceIdentity: FingerprintSchema,
  authorityGeneration: NonNegativeIntSchema,
  expiresAt: IsoInstantSchema,
  generatedAt: IsoInstantSchema,
  order: z.literal(CROSS_DATE_SEARCH_ORDER),
  after: z.strictObject({
    matchRank: z.number().int().min(0).max(CROSS_DATE_SEARCH_MAX_MATCH_RANK),
    enqueuedAt: IsoInstantSchema,
    runId: RunIdSchema,
  }),
  // The pages already served, chained, as read at `generation`.
  served: z.strictObject({
    generation: NonNegativeIntSchema,
    pages: z.number().int().positive(),
    digest: FingerprintSchema,
  }),
});
type CrossDateSearchCursorPayload = z.infer<typeof CrossDateSearchCursorPayloadSchema>;
const CrossDateSearchSnapshotTokenPayloadSchema = z.strictObject({
  version: z.literal(1),
  queryHash: FingerprintSchema,
  sourceIdentity: FingerprintSchema,
  authorityGeneration: NonNegativeIntSchema,
  expiresAt: IsoInstantSchema,
  generatedAt: IsoInstantSchema,
  order: z.literal(CROSS_DATE_SEARCH_ORDER),
});
type CrossDateSearchSnapshotTokenPayload = z.infer<typeof CrossDateSearchSnapshotTokenPayloadSchema>;
const CursorSigningKeySchema = z.instanceof(Uint8Array).refine(
  (key) => key.byteLength === 32,
  "search cursor signing key must contain exactly 32 random bytes",
);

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

const SearchSelectionIssueSchema = z.strictObject({
  code: z.literal("custom"), path: z.tuple([z.enum(["cursor", "snapshotToken"])]), message: z.string().min(1),
});
const SEARCH_SELECTION_REFUSAL = "search-selection-refusal:";

function searchSelectionRefusal(field: "cursor" | "snapshotToken", message: string): never {
  const refusal = z.string().superRefine((_value, context) => {
    context.addIssue({ code: "custom", path: [field], message });
  }).safeParse(field);
  if (refusal.success) throw new Error("search selection refusal schema accepted its deliberate issue");
  throw refusal.error;
}

function cursorRefusal(message: string): never {
  return searchSelectionRefusal("cursor", message);
}

function snapshotTokenRefusal(message: string): never {
  return searchSelectionRefusal("snapshotToken", message);
}

/** The host carries messages for lane errors. Preserve the HTTP validation contract for selection refusals. */
export function withSearchSelectionRefusals<Result>(read: () => Result): Result {
  try { return read(); }
  catch (error) {
    if (error instanceof z.ZodError && error.issues.length === 1) {
      const issue = SearchSelectionIssueSchema.safeParse(error.issues[0]);
      if (issue.success) throw new Error(SEARCH_SELECTION_REFUSAL + JSON.stringify(issue.data), { cause: error });
    }
    throw error;
  }
}

export function rethrowSearchLaneError(error: unknown): never {
  if (error instanceof ReadLaneReadError && error.message.startsWith(SEARCH_SELECTION_REFUSAL)) {
    const issue = SearchSelectionIssueSchema.parse(JSON.parse(error.message.slice(SEARCH_SELECTION_REFUSAL.length)));
    return searchSelectionRefusal(issue.path[0], issue.message);
  }
  throw error;
}

function queryHashOf(query: CrossDateSearchQuery): z.infer<typeof FingerprintSchema> {
  return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify({
    q: query.q,
    scope: query.scope,
    facets: query.facets,
    limit: query.limit,
  })).digest("hex"));
}

function signedTokenDigest(domain: string, encodedPayload: string, signingKey: Uint8Array): string {
  return createHmac("sha256", signingKey)
    .update(domain)
    .update(encodedPayload)
    .digest("hex");
}

function encodeCursor(payload: CrossDateSearchCursorPayload, signingKey: Uint8Array): string {
  const encoded = Buffer.from(canonicalJsonStringify(payload), "utf8").toString("base64url");
  return `sc1.${encoded}.${signedTokenDigest("cross-date-search-cursor:v1\0", encoded, signingKey)}`;
}

function decodeCursor(
  raw: string,
  signingKey: Uint8Array,
  sourceIdentity: z.infer<typeof FingerprintSchema>,
  queryHash: z.infer<typeof FingerprintSchema>,
): CrossDateSearchCursorPayload {
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "sc1") {
    return cursorRefusal("search cursor is malformed or uses an unsupported version");
  }
  const encoded = parts[1];
  const suppliedDigest = parts[2];
  if (encoded === undefined || suppliedDigest === undefined || !/^[0-9a-f]{64}$/.test(suppliedDigest)) {
    return cursorRefusal("search cursor is malformed");
  }
  const expectedDigest = signedTokenDigest("cross-date-search-cursor:v1\0", encoded, signingKey);
  if (!timingSafeEqual(Buffer.from(suppliedDigest, "hex"), Buffer.from(expectedDigest, "hex"))) {
    return cursorRefusal("search cursor signature belongs to a different BFF process or was modified");
  }
  let decoded: string;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return cursorRefusal("search cursor payload is not canonical base64url");
    decoded = bytes.toString("utf8");
  } catch {
    return cursorRefusal("search cursor payload is not valid base64url");
  }
  let untrusted: unknown;
  try {
    untrusted = JSON.parse(decoded);
  } catch {
    return cursorRefusal("search cursor payload is not valid JSON");
  }
  const parsed = CrossDateSearchCursorPayloadSchema.safeParse(untrusted);
  if (!parsed.success) return cursorRefusal("search cursor payload does not match the strict cursor contract");
  if (parsed.data.sourceIdentity !== sourceIdentity) {
    return cursorRefusal("search cursor belongs to a foreign authority source");
  }
  if (parsed.data.queryHash !== queryHash) {
    return cursorRefusal("search cursor belongs to a different query");
  }
  return parsed.data;
}

function encodeSnapshotToken(
  payload: CrossDateSearchSnapshotTokenPayload,
  signingKey: Uint8Array,
): z.infer<typeof CrossDateSearchSnapshotTokenSchema> {
  const encoded = Buffer.from(canonicalJsonStringify(payload), "utf8").toString("base64url");
  return CrossDateSearchSnapshotTokenSchema.parse(
    `ss1.${encoded}.${signedTokenDigest("cross-date-search-snapshot:v1\0", encoded, signingKey)}`,
  );
}

function decodeSnapshotToken(
  rawInput: unknown,
  signingKey: Uint8Array,
  sourceIdentity: z.infer<typeof FingerprintSchema>,
  queryHash: z.infer<typeof FingerprintSchema>,
): CrossDateSearchSnapshotTokenPayload {
  const raw = CrossDateSearchSnapshotTokenSchema.parse(rawInput);
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "ss1") {
    return snapshotTokenRefusal("search snapshot token is malformed or uses an unsupported version");
  }
  const encoded = parts[1];
  const suppliedDigest = parts[2];
  if (encoded === undefined || suppliedDigest === undefined || !/^[0-9a-f]{64}$/.test(suppliedDigest)) {
    return snapshotTokenRefusal("search snapshot token is malformed");
  }
  const expectedDigest = signedTokenDigest("cross-date-search-snapshot:v1\0", encoded, signingKey);
  if (!timingSafeEqual(Buffer.from(suppliedDigest, "hex"), Buffer.from(expectedDigest, "hex"))) {
    return snapshotTokenRefusal(
      "search snapshot token signature belongs to a different BFF process or was modified",
    );
  }
  let decoded: string;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) {
      return snapshotTokenRefusal("search snapshot token payload is not canonical base64url");
    }
    decoded = bytes.toString("utf8");
  } catch {
    return snapshotTokenRefusal("search snapshot token payload is not valid base64url");
  }
  let untrusted: unknown;
  try {
    untrusted = JSON.parse(decoded);
  } catch {
    return snapshotTokenRefusal("search snapshot token payload is not valid JSON");
  }
  const parsed = CrossDateSearchSnapshotTokenPayloadSchema.safeParse(untrusted);
  if (!parsed.success) {
    return snapshotTokenRefusal("search snapshot token payload does not match the strict token contract");
  }
  if (parsed.data.sourceIdentity !== sourceIdentity) {
    return snapshotTokenRefusal("search snapshot token belongs to a foreign authority source");
  }
  if (parsed.data.queryHash !== queryHash) {
    return snapshotTokenRefusal("search snapshot token belongs to a different query");
  }
  return parsed.data;
}

function servedDigest(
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

function resultOf(
  deps: CrossDateSearchQueryDeps,
  record: RunRecord,
  matchRank: number,
  metadata: z.infer<typeof SearchMetadataSchema>,
  displayTitle: string | undefined,
  getRun: CrossDateSearchAuthoritySnapshot["getRun"],
): ServedRunProjection<CrossDateSearchResult> {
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
    // The retained index derives a retired run's subject from its stored checkpoints.
    metadata: workflow.state === "registered" ? metadata : { ...metadata, subject: { state: "unavailable", reason: "withheld" } },
  }, record, getRun);
}

export function createCrossDateSearchService(deps: CrossDateSearchQueryDeps, exportPageSize?: number): CrossDateSearchQueryService {
  const sourceIdentity = FingerprintSchema.parse(deps.sourceIdentity);
  const cursorSigningKey = Buffer.from(CursorSigningKeySchema.parse(deps.cursorSigningKey));
  const search = (
    query: CrossDateSearchQuery,
    selectedSnapshot?: CrossDateSearchSnapshotTokenPayload,
  ): CrossDateSearchPage => {
    const queryHash = queryHashOf(query);
    const limit = Math.min(query.limit, exportPageSize ?? query.limit);
    const cursor = query.cursor === undefined
      ? undefined
      : decodeCursor(query.cursor, cursorSigningKey, sourceIdentity, queryHash);
    const expiresAt = selectedSnapshot?.expiresAt ?? cursor?.expiresAt ?? new Date(deps.clock.now().getTime() + 15 * 60 * 1000).toISOString();
    if (Date.parse(expiresAt) <= deps.clock.now().getTime()) return snapshotTokenRefusal("search snapshot expired; run a fresh query");
    const generatedAt = selectedSnapshot?.generatedAt ?? cursor?.generatedAt ?? deps.clock.now().toISOString();
    return deps.authority.readSnapshot((snapshot) => {
        const authorityGeneration = NonNegativeIntSchema.parse(snapshot.authorityGeneration);
        if (selectedSnapshot !== undefined && selectedSnapshot.authorityGeneration !== authorityGeneration) {
          return snapshotTokenRefusal(
            `search snapshot token names authority generation ${String(selectedSnapshot.authorityGeneration)}, `
            + `but the current snapshot is generation ${String(authorityGeneration)}`,
          );
        }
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
            results: visibleRows.map(({ record, matchRank, metadata, displayTitle }) =>
              resultOf(deps, record, matchRank, metadata, snapshot.displayTitle?.(record) ?? displayTitle, snapshot.getRun)),
            next: lastVisible === undefined || !hasLaterPage ? undefined : {
              matchRank: lastVisible.matchRank,
              enqueuedAt: canonicalUtcInstant(lastVisible.record.envelope.enqueuedAt),
              runId: lastVisible.record.envelope.runId,
            },
          };
        };
        // Every authority write advances the generation, so a cursor continues a later generation
        // only when the pages it already served read back unchanged there.
        let readAhead: { rows: ReturnType<typeof readRows>; offset: number } | undefined;
        if (cursor !== undefined && cursor.served.generation !== authorityGeneration) {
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
        }
        const page = readAhead === undefined ? projectPage(readRows(cursor?.after)) : projectPage(readAhead.rows, readAhead.offset);
        const snapshotGeneration = selectedSnapshot?.authorityGeneration ?? cursor?.authorityGeneration ?? authorityGeneration;
        const nextCursor = page.next === undefined
          ? { state: "absent" as const, reason: "the snapshot has no later matching run" }
          : {
            state: "present" as const,
            value: encodeCursor(CrossDateSearchCursorPayloadSchema.parse({
              version: 1,
              queryHash,
              sourceIdentity,
              authorityGeneration: snapshotGeneration,
              expiresAt,
              generatedAt,
              order: CROSS_DATE_SEARCH_ORDER,
              after: page.next,
              served: {
                generation: authorityGeneration,
                pages: (cursor?.served.pages ?? 0) + 1,
                digest: servedDigest(cursor?.served.digest ?? null, page),
              },
            }), cursorSigningKey),
          };
        return CrossDateSearchPageSchema.parse({
          wireVersion: 1,
          generatedAt,
          snapshot: {
            authorityGeneration: snapshotGeneration,
            order: CROSS_DATE_SEARCH_ORDER,
            token: encodeSnapshotToken(CrossDateSearchSnapshotTokenPayloadSchema.parse({
              version: 1,
              queryHash,
              sourceIdentity,
              authorityGeneration: snapshotGeneration,
              expiresAt,
              generatedAt,
              order: CROSS_DATE_SEARCH_ORDER,
            }), cursorSigningKey),
          },
          totalMatches: page.totalMatches,
          coverage: page.coverage,
          results: page.results,
          nextCursor,
        });
      });
  };
  return Object.freeze({
    search(input: unknown): CrossDateSearchPage {
      return search(CrossDateSearchQuerySchema.parse(input));
    },
    searchSelected(input: unknown, snapshotToken: unknown): CrossDateSearchPage {
      const query = CrossDateSearchSelectionQuerySchema.parse(input);
      const selectedSnapshot = decodeSnapshotToken(
        snapshotToken,
        cursorSigningKey,
        sourceIdentity,
        queryHashOf(query),
      );
      return search(query, selectedSnapshot);
    },
  });
}

export function storedSearchQueuedTitle(database: Pick<AuthorityDatabase, "authority">, runId: string): string | undefined {
  return database.authority.runStateFacts.admission(runId)?.title ?? undefined;
}

export function createAuthorityCrossDateSearchService(input: {
  database: AuthorityDatabase;
  sourceIdentity: string;
  clock: Pick<Clock, "now">;
  cursorSigningKey: Uint8Array;
  descriptors: { resolve(id: string): AnyWorkflowDescriptor | undefined };
  registeredWorkflows?: readonly string[];
  queuedTitle: (runId: string) => string | undefined;
  /** Only for an export whose lane proves all its source tables unchanged between pages. */
  exportPageSize?: number;
}): CrossDateSearchQueryService {
  const { database, sourceIdentity, clock, cursorSigningKey, descriptors, registeredWorkflows, queuedTitle, exportPageSize } = input;
  let exportGeneration: number | undefined;
  return createCrossDateSearchService({ clock, cursorSigningKey, descriptors, sourceIdentity, ...(registeredWorkflows === undefined ? {} : { registeredWorkflows }),
    authority: { readSnapshot: read => database.withAuthorityReadSnapshot(() => read({
      authorityGeneration: exportPageSize === undefined ? database.getMeta().authorityGeneration
        : exportGeneration ??= database.getMeta().authorityGeneration,
      searchRuns: searchInput => database.authority.runs.search(searchInput),
      getRun: id => database.authority.runs.get(id),
      displayTitle: run => {
        const { runId, workflow, itemId, shape } = run.envelope;
        const descriptor = descriptors.resolve(workflow);
        return run.displayName !== undefined && retainedRunProtectedBindings(run).length === 0 ? run.displayName : (() => {
          const receipt = descriptor?.titleProjection !== undefined && shape !== "operation"
            && runResultCurrent(run) && run.lifecycle.outcome === "done" ? database.authority.evidenceReceipts.findByRun(runId) : undefined;
          return (descriptor === undefined ? undefined : resolveResultTitle(descriptor, run, receipt))
            ?? resolveSubjectTitle(descriptor?.subjectProjection, { workflowId: workflow, itemId },
              { latestCheckpoint: (workflowId, item, node) => database.authority.runCheckpoints.latest(workflowId, item, node) })
            ?? queuedTitle(runId) ?? runId;
        })();
      },
    })) },
  }, exportPageSize);
}
