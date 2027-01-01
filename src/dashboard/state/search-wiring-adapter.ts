import { DISPLAY_STATUS_LABELS, queueDisplayOf } from "../../models/dashboard/status-vocabulary.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import type { QueueStatus } from "../surfaces/shared/status/status-model.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CrossDateSearchQuerySchema, CrossDateSearchStateFacetSchema, compareCrossDateSearchResults, currentCorpusSearchQuery, type CrossDateSearchPage, type CrossDateSearchQueryInput } from "../../models/dashboard/search.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { WorkflowBootstrapPrimitive } from "../surfaces/shell/shell-model.js";
import type { DashboardClient } from "../client/index.js";
import type { NavbarData, NavbarSearchResult } from "../surfaces/shell/search/navbar-view-model.js";
import type { PaletteSheet } from "../surfaces/shell/search/search-palette-model.js";
import type { WorkbookLibraryEntry } from "../../models/dashboard/workbook-library.js";
import { queueStatusMark, queueStatusWord } from "../surfaces/shell/search/search-run-status.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { sheetOf } from "../surfaces/spreadsheets/design/sheets-v2-model.js";
import { formatMonthDay } from "../lib/date-format.js";
import { observeVisibleRead } from "../lib/visible-read.js";
import { useWorkbookSession } from "./spreadsheet-wiring-adapter.js";

export const searchMessage = (code: "SEARCH_UNAVAILABLE" | "SEARCH_LIBRARY_UNAVAILABLE" | "SEARCH_SUBJECT_UNAVAILABLE") => formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;

const SEARCH_CURSOR = /^sc1\.[A-Za-z0-9_-]+\.[a-f0-9]{64}$/u;
type SearchSnapshot = Readonly<{ query: ReturnType<typeof CrossDateSearchQuerySchema.parse>; first: CrossDateSearchPage; totalMatches: number; results: readonly CrossDateSearchPage["results"][number][]; cursor?: string }>;

function nextCursorOf(page: CrossDateSearchPage): string | undefined {
  if (page.nextCursor.state !== "present") return undefined;
  if (!SEARCH_CURSOR.test(page.nextCursor.value)) throw new Error("SEARCH_CURSOR_INVALID");
  return page.nextCursor.value;
}

export async function readSearchSnapshot(client: Pick<DashboardClient, "searchRuns">, input: CrossDateSearchQueryInput, signal: AbortSignal): Promise<SearchSnapshot> {
  const query = CrossDateSearchQuerySchema.parse(input);
  const first = await client.searchRuns(query, signal);
  signal.throwIfAborted();
  return { query, first, totalMatches: first.totalMatches, results: first.results, cursor: nextCursorOf(first) };
}

export async function readMoreSearch(client: Pick<DashboardClient, "searchRuns">, previous: SearchSnapshot, signal: AbortSignal): Promise<SearchSnapshot> {
  const { first, results } = previous;
  if (previous.cursor === undefined) return previous;
  const page = await client.searchRuns({ ...previous.query, cursor: previous.cursor }, signal);
  signal.throwIfAborted();
  if (canonicalJsonStringify(page.snapshot) !== canonicalJsonStringify(first.snapshot) || page.totalMatches !== first.totalMatches
    || canonicalJsonStringify(page.coverage) !== canonicalJsonStringify(first.coverage) || page.generatedAt !== first.generatedAt) throw new Error("SEARCH_SNAPSHOT_MISMATCH");
  const ids = new Set(results.map(row => row.runId)), next = [...results];
  for (const row of page.results) {
    const last = next.at(-1);
    if (ids.has(row.runId) || (last !== undefined && compareCrossDateSearchResults(last, row) > 0)) throw new Error("SEARCH_PAGE_IDENTITY_MISMATCH");
    ids.add(row.runId); next.push(row);
  }
  const cursor = nextCursorOf(page);
  if (cursor === undefined && next.length !== first.totalMatches) throw new Error("SEARCH_INCOMPLETE");
  if (cursor === previous.cursor) throw new Error("SEARCH_CURSOR_INVALID");
  return { ...previous, results: next, cursor };
}

const SEARCH_STATE_TO_QUEUE: Readonly<Record<CrossDateSearchPage["results"][number]["state"], QueueStatus>> = {
  queued: "queued", claimed: "running", validating: "running", running: "running", "parked-gate": "awaiting-approval", "parked-write": "blocked",
  done: "done", failed: "failed", interrupted: "interrupted", cancelled: "cancelled", discarded: "cancelled", superseded: "cancelled",
};

export function searchResults(snapshot: Pick<SearchSnapshot, "results">, openable?: ReadonlySet<string>): readonly NavbarSearchResult[] {
  return snapshot.results.map(row => ({ id: row.runId, status: queueDisplayOf(SEARCH_STATE_TO_QUEUE[row.state]),
    ...(openable !== undefined && row.registration.state === "registered" && !openable.has(row.workflowId) ? { unopenable: true } : {}),
    subject: row.displayTitle ?? (row.metadata.subject.state === "available" ? row.metadata.subject.value : searchMessage("SEARCH_SUBJECT_UNAVAILABLE")),
    workflow: row.registration.state === "registered" ? row.registration.label : UNAVAILABLE_WORKFLOW_LABEL,
    day: row.partitionDay, state: DISPLAY_STATUS_LABELS[queueDisplayOf(SEARCH_STATE_TO_QUEUE[row.state])],
    ...(row.runNumber.state === "present" ? { publicId: String(row.runNumber.value) } : {}),
    destination: { kind: "run", runId: row.runId, day: row.partitionDay },
  }));
}

export function withQueueRows(results: readonly NavbarSearchResult[], queue: ReadonlyMap<string, QueueSurfaceWire>): readonly NavbarSearchResult[] {
  const missing = searchMessage("SEARCH_SUBJECT_UNAVAILABLE");
  return results.map(result => {
    const row = queue.get(result.id);
    if (row === undefined) return result;
    return { ...result, ...queueStatusMark(row), state: queueStatusWord(row), ...(result.subject === missing ? { subject: row.title } : {}) };
  });
}

export const paletteSheets = (entries: readonly WorkbookLibraryEntry[]): readonly PaletteSheet[] =>
  entries.filter(entry => entry.state.origin.kind !== "unavailable" && !entry.state.removed).map(sheetOf)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(sheet => ({ id: sheet.id, name: sheet.name, detail: `v${sheet.version} · Updated ${formatMonthDay(sheet.updatedAt, undefined, "short")}` }));

export function workspaceSearchQuery(query: string, workflows: readonly Pick<WorkflowBootstrapPrimitive, "id" | "label">[]): CrossDateSearchQueryInput {
  const normalized = query.trim().toLowerCase();
  const matches = workflows.filter(workflow => workflow.label.toLowerCase() === normalized);
  const state = CrossDateSearchStateFacetSchema.safeParse(normalized);
  const base = currentCorpusSearchQuery(query);
  if (matches.length === 1) return { ...base, q: "", facets: { workflow: matches[0].id } };
  if (state.success) return { ...base, q: "", facets: { state: state.data } };
  return base;
}

export function useLibrarySheets(client: DashboardClient, enabled: boolean, authority?: object): Readonly<{ sheets: readonly PaletteSheet[]; unavailable?: string }> {
  const adapter = useWorkbookSession(client, authority);
  useEffect(() => { if (enabled) return observeVisibleRead(request => adapter.loadCatalogOnly(request.signal)); }, [adapter, enabled, authority]);
  const catalog = useSyncExternalStore(adapter.subscribe, () => enabled ? adapter.snapshot().catalog : undefined, () => undefined);
  const failed = useSyncExternalStore(adapter.subscribe, () => enabled && adapter.snapshot().catalogReadFailed, () => false);
  const sheets = useMemo(() => catalog === undefined ? [] : paletteSheets(catalog), [catalog]);
  return failed ? { sheets, unavailable: searchMessage("SEARCH_LIBRARY_UNAVAILABLE") } : { sheets };
}

const NO_QUEUE: ReadonlyMap<string, QueueSurfaceWire> = new Map();
export const SEARCH_PAUSE_MS = 150;

function scheduleSearch(controller: AbortController, read: () => void) {
  const search = () => {
    if (document.visibilityState === "hidden") document.addEventListener("visibilitychange", search, { once: true, signal: controller.signal });
    else read();
  };
  const timer = setTimeout(search, SEARCH_PAUSE_MS);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

export function useSearchWiring({ client, enabled, query, today, epoch, workflows, queue = NO_QUEUE }: { client: DashboardClient; enabled: boolean; query: string; today: string; epoch: object; workflows: readonly Pick<WorkflowBootstrapPrimitive, "id" | "label">[]; queue?: ReadonlyMap<string, QueueSurfaceWire> }): NavbarData {
  const request = useMemo(() => ({ client, enabled, query, today, epoch, workflows }), [client, enabled, query, today, epoch, workflows]);
  const [settled, setSettled] = useState<{ request: typeof request; snapshot?: SearchSnapshot; more?: "failed" }>();
  const active = useRef({ request, settled });
  active.current = { request, settled };
  const reading = useRef<AbortController | undefined>(undefined);
  const requestedPage = useRef<typeof settled>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    reading.current = controller;
    requestedPage.current = undefined;
    return scheduleSearch(controller, () => {
      void readSearchSnapshot(client, workspaceSearchQuery(query, workflows), controller.signal).then(snapshot => {
        if (active.current.request !== request || controller.signal.aborted) return;
        setSettled({ request, snapshot });
      }, () => {
        if (active.current.request === request && !controller.signal.aborted) setSettled({ request });
      });
    });
  }, [client, enabled, query, workflows, request]);
  const openable = useMemo(() => new Set(workflows.map(flow => flow.id)), [workflows]);
  const more = useCallback(() => {
    const current = settled;
    if (current?.request !== active.current.request || current !== active.current.settled || current.snapshot?.cursor === undefined || requestedPage.current === current) return;
    const controller = reading.current;
    if (controller === undefined || controller.signal.aborted) return;
    requestedPage.current = current;
    readMoreSearch(client, current.snapshot, controller.signal).then(snapshot => {
      if (active.current.request !== current.request || controller.signal.aborted) return;
      setSettled({ request: current.request, snapshot });
    }, () => {
      if (active.current.request !== current.request || controller.signal.aborted) return;
      setSettled({ ...current, more: "failed" });
    });
  }, [settled, client]);
  return useMemo(() => {
    const current = settled?.request === request ? settled : undefined;
    if (current === undefined) return { today, counts: {}, results: [], loading: true };
    if (current.snapshot === undefined) return { today, counts: {}, results: [], unavailable: searchMessage("SEARCH_UNAVAILABLE") };
    const { snapshot } = current;
    return { today, counts: {}, results: withQueueRows(searchResults(snapshot, openable), queue), totalMatches: snapshot.totalMatches,
      ...(snapshot.cursor !== undefined && current.more !== "failed" ? { more } : {}),
      ...(current.more === "failed" ? { retryMore: more } : {}) };
  }, [settled, request, today, queue, openable, more]);
}
