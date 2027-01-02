import assert from "node:assert/strict";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, it } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { WorkbookLibraryEntrySchema } from "../../../src/models/dashboard/workbook-library.js";
import { SEARCH_PAUSE_MS, paletteSheets, readMoreSearch, readSearchSnapshot, searchResults, withQueueRows, useLibrarySheets, useSearchWiring, searchMessage, workspaceSearchQuery } from "../../../src/dashboard/state/search-wiring-adapter.js";
import { CrossDateSearchPageSchema, type CrossDateSearchQueryInput } from "../../../src/models/dashboard/search.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { useWorkbookSession } from "../../../src/dashboard/state/spreadsheet-wiring-adapter.js";
import { zeroMatchSearchPage } from "../../support/helpers/dashboard/search-page-fixtures.js";
import type { QueueSurfaceWire } from "../../../src/dashboard/surfaces/queue/queue-model.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import type { NavbarData } from "../../../src/dashboard/surfaces/shell/search/navbar-view-model.js";

const environment = await builtinEnvironments.jsdom.setup(globalThis, {});
const { createRoot } = await import("react-dom/client");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });
afterAll(async () => environment.teardown(globalThis));
const cursor = `sc1.e30.${"a".repeat(64)}`;
function result(n: number) { return { runId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, traceId: "pl-120000-0099", workflowId: "person-lookup", partitionDay: "2026-08-03",
  registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" }, state: "done", shape: "single", dryRun: true, priority: "bulk", systems: [],
  runNumber: { state: "absent", reason: "not recorded" }, retryOf: { state: "absent", reason: "first" }, enqueuedAt: "2026-08-03T12:00:00Z", endedAt: { state: "absent", reason: "not recorded" }, match: { field: "workflow", strength: "contains" },
  metadata: { subject: { state: "available", value: `Subject ${n}` }, actor: { state: "unavailable", reason: "not-recorded" }, version: 1, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }; }
function page(n: number, next = false) { return CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 2, coverage: { matched: 2, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, results: [result(n)], nextCursor: next ? { state: "present", value: cursor } : { state: "absent", reason: "end" } }); }
it("reads one page on open and the next only on demand, under the same snapshot", async () => {
  const requests: CrossDateSearchQueryInput[] = [];
  const client = { searchRuns: async (query: CrossDateSearchQueryInput) => { requests.push(query); return requests.length === 1 ? page(1, true) : page(2); } };
  const first = await readSearchSnapshot(client, { q: "person", facets: { from: "2026-08-01", to: "2026-08-04", workflow: "person-lookup" }, limit: 1 }, new AbortController().signal);
  assert.equal(requests.length, 1); assert.equal(first.totalMatches, 2); assert.equal(first.results.length, 1); assert.equal(first.cursor, cursor);
  const all = await readMoreSearch(client, first, new AbortController().signal);
  assert.deepEqual(requests[1], { ...requests[0], cursor });
  assert.equal(all.results.length, 2); assert.equal(all.cursor, undefined);
  assert.equal(searchResults(all)[1].destination?.kind, "run");
});
it("refuses inconsistent snapshots, repeated cursors, duplicates, incomplete totals and authority refusals", async () => {
  for (const second of [CrossDateSearchPageSchema.parse({ ...page(2), totalMatches: 3 }), { ...page(2), snapshot: { ...page(2).snapshot, token: "different" } }, page(1), page(2, true)]) {
    const first = await readSearchSnapshot({ searchRuns: async () => page(1, true) }, { q: "person" }, new AbortController().signal);
    await assert.rejects(readMoreSearch({ searchRuns: async () => second }, first, new AbortController().signal));
  }
  const early = await readSearchSnapshot({ searchRuns: async () => page(1, true) }, { q: "person" }, new AbortController().signal);
  await assert.rejects(readMoreSearch({ searchRuns: async () => CrossDateSearchPageSchema.parse({ ...page(2), totalMatches: 2, results: [] }) }, early, new AbortController().signal), /INCOMPLETE/);
  await assert.rejects(readSearchSnapshot({ searchRuns: async () => { throw new Error("cursor expired"); } }, { q: "person", cursor }, new AbortController().signal), /cursor expired/);
});
it("keeps unavailable subject explicit without inventing an alias or destination", async () => {
  const missing = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1, results: [{ ...result(1), metadata: { ...result(1).metadata, subject: { state: "unavailable", reason: "withheld" } } }] });
  const snapshot = await readSearchSnapshot({ searchRuns: async () => missing }, { q: "x" }, new AbortController().signal);
  const row = searchResults(snapshot)[0]; assert.equal(row.subject, searchMessage("SEARCH_SUBJECT_UNAVAILABLE")); assert.equal(row.publicId, undefined);
  assert.deepEqual(row.destination, { kind: "run", runId: missing.results[0].runId, day: "2026-08-03" });
});
it("shows the queue's display label for a raw run state", async () => {
  const states = ["parked-gate", "parked-write", "done", "failed", "queued", "interrupted"] as const;
  const labelled = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: states.length, results: states.map((state, n) => ({ ...result(n), state })) });
  const snapshot = await readSearchSnapshot({ searchRuns: async () => labelled }, { q: "x" }, new AbortController().signal);
  assert.deepEqual(searchResults(snapshot).map(row => row.state), ["Review", "Write parked", "Done", "Failed", "Queued", "Interrupted"]);
});
const entry = (libraryId: string, name: string, version: number, updatedAt: string) => WorkbookLibraryEntrySchema.parse({
  libraryId, version, name, updatedAt, rowCount: 1,
  worksheets: [{ id: "people", name: "People" }], metadata: { typeId: "roster-type", sharePoint: null },
  type: { id: "roster-type", name: "Roster", keyFieldId: "email", fields: ["email"], defaultWorkbookId: libraryId },
  state: { libraryId, revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
it("tells a rejected library read apart from an empty library", async () => {
  let reject = true;
  const next = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), workbookCatalog: async () => [],
    workbookCompatibility: async () => ({ workflows: [], libraries: [] }), workbookTypes: async () => [] };
  const client = { ...next, workbookCatalog: async () => { if (reject) throw new Error("storage"); return []; } };
  let seen: ReturnType<typeof useLibrarySheets> | undefined;
  function Probe({ tick }: { tick: number }) { seen = useLibrarySheets(client, tick >= 0); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe, { tick: 0 })));
  assert.equal(seen?.unavailable, searchMessage("SEARCH_LIBRARY_UNAVAILABLE"));
  reject = false;
  function Retry() { seen = useLibrarySheets(next, true); return null; }
  await act(async () => root?.render(createElement(Retry)));
  assert.equal(seen?.unavailable, undefined); assert.deepEqual(seen?.sheets, []);
});
it("reports a pending library read as loading and keeps loaded rows through a failed re-read", async () => {
  const sheet = entry("x", "Roster", 1, "2026-11-01T12:00:00Z");
  const reads: { finish: (records: readonly typeof sheet[]) => void; fail: () => void }[] = [];
  let compatibilityReads = 0;
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test" }),
    workbookCatalog: () => new Promise<readonly typeof sheet[]>((resolve, reject) => { reads.push({ finish: resolve, fail: () => reject(new Error("storage")) }); }),
    workbookCompatibility: async () => { compatibilityReads++; return { workflows: [], libraries: [{ libraryId: "x", version: 1, sheets: [] }] }; },
    workbookTypes: async () => [] };
  let seen: ReturnType<typeof useLibrarySheets> | undefined;
  let adapter: ReturnType<typeof useWorkbookSession> | undefined;
  function Probe({ open }: { open: boolean }) {
    adapter = useWorkbookSession(client);
    seen = useLibrarySheets(client, open);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe, { open: true })));
  assert.equal(seen?.sheets.length, 0); assert.equal(seen?.unavailable, undefined);
  await act(async () => reads[0].finish([sheet]));
  assert.deepEqual(seen?.sheets.map(row => row.name), ["Roster"]); assert.equal(seen?.unavailable, undefined);
  await act(async () => root?.render(createElement(Probe, { open: false })));
  await act(async () => root?.render(createElement(Probe, { open: true })));
  assert.deepEqual(seen?.sheets.map(row => row.name), ["Roster"]); assert.equal(seen?.unavailable, undefined);
  assert.equal(compatibilityReads, 0);
  await act(async () => { await adapter?.loadCatalog(); });
  assert.equal(compatibilityReads, 1);
  assert.equal(reads.length, 1);
  await act(async () => { const refresh = adapter?.refreshCatalog(); reads[1].fail(); await refresh; });
  assert.deepEqual(seen?.sheets.map(row => row.name), ["Roster"]); assert.equal(seen?.unavailable, searchMessage("SEARCH_LIBRARY_UNAVAILABLE"));
});
const pause = () => act(async () => { await new Promise(resolve => setTimeout(resolve, SEARCH_PAUSE_MS + 100)); });

it("does no reads in mock/closed mode and suppresses a stale query result", async () => {
  const requests: { q: string; finish: (page: unknown) => void }[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => new Promise<Response>(resolve => {
    requests.push({ q: new URL(url).searchParams.get("q") ?? "", finish: value => resolve(Response.json(value)) });
  }) });
  let data: NavbarData | undefined; const epoch = {}, workflows: Parameters<typeof workspaceSearchQuery>[1] = [];
  function Probe({ query, enabled }: { query: string; enabled: boolean }) { data = useSearchWiring({ client, query, enabled, today: "2026-08-03", epoch, workflows }); return null; }
  root = createRoot(document.createElement("div"));
  const render = async (query: string, enabled: boolean) => { await act(async () => root?.render(createElement(Probe, { query, enabled }))); };
  await render("old", false); assert.equal(requests.length, 0);
  await render("old", true); await pause(); await render("new", true); await pause();
  assert.equal(requests.length, 2);
  await act(async () => requests[1].finish(zeroMatchSearchPage()));
  assert.equal(data?.totalMatches, 0);
  await act(async () => requests[0].finish({ ...zeroMatchSearchPage(), totalMatches: 1, results: [result(1)] }));
  assert.equal(data?.totalMatches, 0); assert.equal(data?.results.length, 0);
});

it.each([
  ["  pErSoN LoOkUp  ", "", "person-lookup", null],
  ["  FAILED  ", "", null, "failed"],
  ["pl-120000-0099", "pl-120000-0099", null, null],
  ["Person", "Person", null, null],
] as const)("maps exact workflow/status search %s through canonical facets and preserves ordinary text", async (query, q, workflow, state) => {
  const requests: URL[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
    requests.push(new URL(url)); return Response.json(zeroMatchSearchPage());
  } });
  const workflows = [{ id: WorkflowIdSchema.parse("person-lookup"), label: "Person Lookup" }];
  const epoch = {};
  function Probe() { useSearchWiring({ client, enabled: true, query, today: "2026-08-03", epoch, workflows }); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe)));
  await pause();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get("q"), q);
  assert.equal(requests[0].searchParams.get("workflow"), workflow);
  assert.equal(requests[0].searchParams.get("state"), state);
  assert.equal(requests[0].searchParams.get("scope"), "all");
});

it("keeps ambiguous labels and ordinary names as text queries", () => {
  const workflows = [{ id: WorkflowIdSchema.parse("person-lookup"), label: "Same" }, { id: WorkflowIdSchema.parse("separations"), label: "Same" }];
  assert.deepEqual(workspaceSearchQuery("Same", workflows), { q: "Same", scope: "all", facets: {}, limit: 20 });
  assert.deepEqual(workspaceSearchQuery("Fable, Rowan", workflows), { q: "Fable, Rowan", scope: "all", facets: {}, limit: 20 });
});

it("drops a settlement when bootstrap workflow metadata changes under the same search text", async () => {
  const pending: { url: URL; finish: (page: unknown) => void }[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => new Promise<Response>(resolve => {
    pending.push({ url: new URL(url), finish: value => resolve(Response.json(value)) });
  }) });
  const epoch = {};
  let data: NavbarData | undefined;
  function Probe({ workflows }: { workflows: Parameters<typeof workspaceSearchQuery>[1] }) {
    data = useSearchWiring({ client, enabled: true, query: "Lookup", workflows, today: "2026-08-03", epoch }); return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe, { workflows: [{ id: WorkflowIdSchema.parse("person-lookup"), label: "Lookup" }] })));
  await pause();
  await act(async () => root?.render(createElement(Probe, { workflows: [{ id: WorkflowIdSchema.parse("separations"), label: "Lookup" }] })));
  await pause();
  assert.deepEqual(pending.map(request => request.url.searchParams.get("workflow")), ["person-lookup", "separations"]);
  await act(async () => pending[1].finish(zeroMatchSearchPage()));
  assert.equal(data?.totalMatches, 0);
  await act(async () => pending[0].finish({ ...zeroMatchSearchPage(), totalMatches: 1, results: [result(1)] }));
  assert.equal(data?.totalMatches, 0);
  assert.equal(data?.results.length, 0);
});

const queued = (status: string, extra: object = {}) => ({ title: "EID 1", status, operatorWait: { state: "absent", reason: "none" }, liveMessage: { state: "absent", reason: "none" }, surfaceKind: "run", ...extra }) as unknown as QueueSurfaceWire;
it("uses the queue badge word for a queued run and fills unknown subjects from queue titles", () => {
  const row = (id: string, subject: string) => ({ id, subject, workflow: "W", day: "2026-08-03", state: "Running", status: "running" as const });
  const missing = searchMessage("SEARCH_SUBJECT_UNAVAILABLE");
  const out = withQueueRows([row("a", missing), row("b", missing), row("c", "Kept"), row("d", "Kept"), row("e", "Kept"), row("f", "Kept")], new Map([
    ["a", queued("running", { operatorWait: { state: "present", value: {} } })], ["c", queued("done")],
    ["d", queued("running", { pauseControl: { state: "paused" } })], ["e", queued("running", { pauseControl: { state: "pause-pending" } })],
    ["f", queued("queued", { liveMessage: { state: "present", value: "Starting" } })]]));
  assert.deepEqual(out.map(result => result.subject), ["EID 1", missing, "Kept", "Kept", "Kept", "Kept"]);
  assert.deepEqual(out.map(result => result.state), ["Needs Duo", "Running", "Done", "Paused", "Pausing", "Starting"]);
  assert.deepEqual(out.map(result => result.paused ? "paused" : result.status), ["waiting", "running", "verifiedDone", "paused", "running", "queued"]);
});
it("marks a run of a workflow without a dashboard page and lists library sheets", async () => {
  const snapshot = await readSearchSnapshot({ searchRuns: async () => CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 2, results: [result(1), { ...result(2), workflowId: "check-in-ucpath" }] }) }, { q: "x" }, new AbortController().signal);
  assert.deepEqual(searchResults(snapshot, new Set(["person-lookup"])).map(row => row.unopenable), [undefined, true]);
  assert.deepEqual(paletteSheets([entry("x", "Old", 1, "2026-11-01T12:00:00Z"), entry("y", "New", 3, "2026-11-08T12:00:00Z")]).map(item => [item.name, item.detail]), [["New", "v3 · Updated Nov 8"], ["Old", "v1 · Updated Nov 1"]]);
});
it("shows the same content revision and timestamp as Spreadsheets", () => {
  const current = entry("r", "Roster", 2, "2026-11-05T12:00:00Z");
  assert.equal(current.version, 2);
  assert.deepEqual(paletteSheets([current]).map(item => item.detail), ["v2 · Updated Nov 5"]);
  assert.deepEqual(paletteSheets([{ ...current, state: { ...current.state, removed: true } }]), []);
});

it("uses the durable display name before indexed subject text", async () => {
  const named = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1,
    results: [{ ...result(1), displayTitle: "Intake packet" }] });
  const snapshot = await readSearchSnapshot({ searchRuns: async () => named }, { q: "" }, new AbortController().signal);
  assert.equal(searchResults(snapshot)[0].subject, "Intake packet");
});

it("never uses an unregistered workflow's raw id as its display label", async () => {
  const historical = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1,
    results: [{ ...result(1), workflowId: "historical-workflow",
      registration: { state: "unregistered", reason: "workflow declaration unavailable" } }] });
  const snapshot = await readSearchSnapshot({ searchRuns: async () => historical }, { q: "" }, new AbortController().signal);
  assert.equal(searchResults(snapshot)[0].workflow, "Unavailable workflow");
});

it("sends one search after the operator pauses, not one per keystroke", async () => {
  const requests: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => { requests.push(new URL(url).searchParams.get("q") ?? ""); return Response.json(zeroMatchSearchPage()); } });
  const epoch = {}, workflows: Parameters<typeof workspaceSearchQuery>[1] = [];
  let data: NavbarData | undefined;
  function Probe({ query }: { query: string }) { data = useSearchWiring({ client, enabled: true, query, today: "2026-08-03", epoch, workflows }); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe, { query: "" })));
  assert.deepEqual(requests, []); assert.equal(data?.loading, true);
  for (const typed of ["a", "ar", "arc", "arch", "arche", "archer"]) await act(async () => root?.render(createElement(Probe, { query: typed })));
  assert.deepEqual(requests, []);
  await pause();
  assert.deepEqual(requests, ["archer"]); assert.equal(data?.loading, undefined); assert.equal(data?.totalMatches, 0);
  await act(async () => root?.render(createElement(Probe, { query: "" })));
  await pause();
  assert.deepEqual(requests, ["archer", ""]);
});

it("opens with one page request and reads the next only when asked", async () => {
  const requests: (string | null)[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => { const cursorParam = new URL(url).searchParams.get("cursor"); requests.push(cursorParam); return Response.json(cursorParam === null ? page(1, true) : page(2)); } });
  const epoch = {}, workflows: Parameters<typeof workspaceSearchQuery>[1] = [];
  let data: NavbarData | undefined;
  function Probe() { data = useSearchWiring({ client, enabled: true, query: "", today: "2026-08-03", epoch, workflows }); return null; }
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(createElement(Probe)));
  await pause();
  assert.deepEqual(requests, [null]); assert.equal(data?.results.length, 1); assert.equal(data?.totalMatches, 2);
  await act(async () => { data?.more?.(); data?.more?.(); });
  assert.equal(requests.length, 2); assert.equal(data?.results.length, 2); assert.equal(data?.more, undefined);
});

it.each(["responds", "fails"] as const)("keeps the active cursor guarded when a superseded page %s", async outcome => {
  const oldPage = Promise.withResolvers<ReturnType<typeof page>>();
  const activePage = Promise.withResolvers<ReturnType<typeof page>>();
  const requests: (string | undefined)[][] = [];
  const client = {
    ...createDashboardClient({ baseUrl: "http://fixture.test" }),
    searchRuns: async ({ q, cursor: requestedCursor }: CrossDateSearchQueryInput) => {
      requests.push([q, requestedCursor]);
      if (requestedCursor === undefined) return page(q === "old" ? 1 : 3, true);
      return q === "old" ? oldPage.promise : activePage.promise;
    },
  };
  const epoch = {}, workflows: Parameters<typeof workspaceSearchQuery>[1] = [];
  let data: NavbarData | undefined;
  function Probe({ query }: { query: string }) {
    data = useSearchWiring({ client, enabled: true, query, today: "2026-08-03", epoch, workflows });
    return null;
  }
  root = createRoot(document.createElement("div"));
  for (const query of ["old", "active"]) {
    await act(async () => root?.render(createElement(Probe, { query })));
    await pause();
    await act(async () => { assert.ok(data?.more); data.more(); });
  }
  const expected = [["old", undefined], ["old", cursor], ["active", undefined], ["active", cursor]];
  assert.deepEqual(requests, expected);
  await act(async () => {
    if (outcome === "responds") oldPage.resolve(page(2));
    else oldPage.reject(new Error("old page failed"));
  });
  assert.deepEqual(data?.results.map(row => row.id), [result(3).runId]);
  await act(async () => { assert.ok(data?.more); data.more(); });
  assert.deepEqual(requests, expected);
  await act(async () => activePage.resolve(page(4)));
  assert.deepEqual(data?.results.map(row => row.id), [result(3).runId, result(4).runId]);
  assert.equal(data?.more, undefined);
});

function mountSearch(searchRuns: DashboardClient["searchRuns"]) {
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), searchRuns };
  const epoch = {}, workflows: Parameters<typeof workspaceSearchQuery>[1] = [];
  let data: NavbarData | undefined;
  function Probe({ query, today }: { query: string; today: string }) {
    data = useSearchWiring({ client, enabled: true, query, today, epoch, workflows });
    return null;
  }
  root = createRoot(document.createElement("div"));
  return {
    show: async (query: string, today = "2026-08-03") => {
      await act(async () => root?.render(createElement(Probe, { query, today })));
      await pause();
    },
    data: () => {
      assert.ok(data);
      return data;
    },
    ids: () => data?.results.map(row => row.id),
  };
}

it.each([
  ["that is rejected", async () => { throw new Error("page unavailable"); }],
  ["from another snapshot", async () => ({ ...page(2), snapshot: { ...page(2).snapshot, token: "different" } })],
  ["that repeats a row", async () => page(1)],
] as const)("keeps the loaded rows after a next page %s and retries its cursor once", async (_failure, failedPage) => {
  const retried = Promise.withResolvers<ReturnType<typeof page>>();
  const requests: (string | undefined)[] = [];
  const search = mountSearch(({ cursor: requestedCursor }) => {
    requests.push(requestedCursor);
    if (requestedCursor === undefined) return Promise.resolve(page(1, true));
    return requests.length === 2 ? failed : retried.promise;
  });
  await search.show("");
  const more = search.data().more, failed = failedPage();
  await act(async () => {
    more?.();
    await failed.then(() => undefined, () => undefined);
    assert.equal(search.data().more, more);
    more?.();
  });
  assert.deepEqual(search.ids(), [result(1).runId]);
  assert.equal(search.data().more, undefined);
  const retry = search.data().retryMore;
  assert.ok(retry);
  assert.deepEqual(requests, [undefined, cursor]);
  await act(async () => {
    retry();
    retry();
  });
  assert.deepEqual(requests, [undefined, cursor, cursor]);
  await act(async () => {
    retried.resolve(page(2));
    await retried.promise.then(() => undefined);
    assert.equal(search.data().retryMore, retry);
    retry();
  });
  await act(async () => retry());
  assert.deepEqual(requests, [undefined, cursor, cursor]);
  assert.deepEqual(search.ids(), [result(1).runId, result(2).runId]);
  assert.equal(search.data().retryMore, undefined);
  assert.equal(search.data().more, undefined);
});

it.each(["responds", "fails"] as const)("ignores a retried page that %s after the query changes", async outcome => {
  const retried = Promise.withResolvers<ReturnType<typeof page>>();
  const requests: (string | undefined)[][] = [];
  const search = mountSearch(async ({ q, cursor: requestedCursor }) => {
    requests.push([q, requestedCursor]);
    if (requestedCursor === undefined) return page(q === "old" ? 1 : 3, true);
    if (requests.length === 2) throw new Error("page unavailable");
    return retried.promise;
  });
  await search.show("old");
  await act(async () => search.data().more?.());
  const retry = search.data().retryMore;
  assert.ok(retry);
  await act(async () => retry());
  await search.show("active");
  await act(async () => {
    if (outcome === "responds") retried.resolve(page(2));
    else retried.reject(new Error("page unavailable"));
  });
  await act(async () => retry());
  assert.deepEqual(requests, [["old", undefined], ["old", cursor], ["old", cursor], ["active", undefined]]);
  assert.deepEqual(search.ids(), [result(3).runId]);
  assert.equal(search.data().retryMore, undefined);
  assert.ok(search.data().more);
});

it("retires the failed page cursor when the dashboard day changes", async () => {
  const fresh = Promise.withResolvers<ReturnType<typeof page>>();
  const requests: (string | undefined)[] = [];
  const search = mountSearch(async ({ cursor: requestedCursor }) => {
    requests.push(requestedCursor);
    if (requests.length === 1) return page(1, true);
    if (requests.length === 2) throw new Error("page unavailable");
    return fresh.promise;
  });
  await search.show("");
  await act(async () => search.data().more?.());
  const retry = search.data().retryMore;
  assert.ok(retry);
  await search.show("", "2026-08-04");
  assert.equal(search.data().retryMore, undefined);
  await act(async () => retry());
  assert.deepEqual(requests, [undefined, cursor, undefined]);
  await act(async () => fresh.resolve(page(3, true)));
  assert.deepEqual(search.ids(), [result(3).runId]);
});
