import assert from "node:assert/strict";
import { it } from "vitest";
import { navigationPlugin } from "../../../../../src/backend/assistant/plugins/navigation/index.js";
import { AssistantToolRefusal, type AssistantToolContext } from "../../../../../src/backend/assistant/plugins/plugin.js";
import type { AssistantPluginDeps } from "../../../../../src/backend/assistant/plugins/registry.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { assistantNavigation } from "../../../../../src/backend/assistant/replies.js";
import { CrossDateSearchPageSchema } from "../../../../../src/models/dashboard/search.js";
import { WorkbookLibraryEntrySchema } from "../../../../../src/models/dashboard/workbook-library.js";
import { zeroMatchSearchPage } from "../../../../support/helpers/dashboard/search-page-fixtures.js";

const unused = () => { throw new Error("navigation did not need this owner"); };
const day = "2026-11-08";
const runId = "00000000-0000-4000-8000-000000000002";

function fixture(operatorText: string, deps: Partial<Pick<AssistantPluginDeps, "search" | "workbooks">> = {}) {
  const [tool] = navigationPlugin({ search: unused, workbooks: unused, ...deps }).tools;
  assert.ok(tool?.kind === "read");
  const context: AssistantToolContext = { actorId: "local-operator", conversationId: "00000000-0000-4000-8000-000000000001",
    operatorText, references: createAssistantReferenceTable(1), signal: new AbortController().signal, assertCurrent() {}, assertRetainedCurrent() {} };
  return { context, invoke: (target: unknown) => tool.invoke(tool.parameters.parse({ target }), context) };
}

it.each([
  { kind: "day", day },
  { kind: "page", page: "spreadsheets" },
  { kind: "page", page: "explorer" },
  { kind: "page", page: "analytics" },
])("returns $kind privately to the reply for the issuing turn", async target => {
  const { context, invoke } = fixture("Open the dashboard view.");
  assert.deepEqual(await invoke(target), { status: "ready" });
  assert.deepEqual(assistantNavigation(context), target);
  assert.equal(assistantNavigation({ ...context }), undefined);
});

it("refuses Settings, unknown pages and unissued run references", async () => {
  const { context, invoke } = fixture("Open Settings.");
  for (const target of [{ kind: "page", page: "settings" }, { kind: "page", page: "nowhere" }, { kind: "run", run: "[[R1.g1]]" }]) {
    await assert.rejects(async () => invoke(target), (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_RESPONSE_REFUSED");
    assert.equal(assistantNavigation(context), undefined);
  }
});

it("carries a Queue filter without issuing a command", async () => {
  const { context, invoke } = fixture("Show failed runs in Queue.");
  assert.deepEqual(await invoke({ kind: "queue", filter: "failed" }), { status: "ready" });
  assert.deepEqual(assistantNavigation(context), { kind: "queue", filter: "failed", query: { q: "", scope: "all", facets: {} } });
});

it("takes a run's exact identity and day from search without exposing them to the model", async () => {
  const search = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1,
    coverage: { matched: 1, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 },
    results: [{ runId, traceId: "pl-120000-0099", workflowId: "person-lookup", partitionDay: day, enqueuedAt: `${day}T12:00:00Z`,
      registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" },
      state: "done", shape: "single", dryRun: false, priority: "bulk", systems: [], runNumber: { state: "absent", reason: "not recorded" },
      retryOf: { state: "absent", reason: "first" }, endedAt: { state: "absent", reason: "not recorded" }, match: { field: "run", strength: "exact" },
      metadata: { subject: { state: "unavailable", reason: "not-recorded" }, actor: { state: "unavailable", reason: "not-recorded" },
        version: 2, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }] });
  const { context, invoke } = fixture("Open those Logs.", { search(query) {
    assert.deepEqual(query, { q: runId, scope: "run", facets: {}, limit: 1 });
    return search;
  } });
  const stale = context.references.issue("R", runId, "Lookup", runId, 1);
  await assert.rejects(invoke({ kind: "run", run: stale }), (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_STALE");
  assert.equal(assistantNavigation(context), undefined);
  const current = context.references.issue("R", runId, "Lookup", runId, 2);
  assert.deepEqual(await invoke({ kind: "run", run: current }), { status: "ready" });
  assert.deepEqual(assistantNavigation(context), { kind: "run", runId, day, section: "logs" });
});

function workbookEntry(libraryId: string, name: string) {
  return WorkbookLibraryEntrySchema.parse({ libraryId, version: 1, name, updatedAt: "2026-11-08T12:00:00Z", rowCount: 1,
    metadata: { typeId: "tracker", sharePoint: null }, type: { id: "tracker", name: "Tracker", keyFieldId: "email", fields: ["email"], defaultWorkbookId: libraryId },
    worksheets: [{ id: "tracker", name: "Tracker" }],
    state: { libraryId, revision: 1, selectedVersionId: "current", removed: false, pinned: false, tags: [], origin: { kind: "local" },
      versions: [{ id: "current", name: "Current", snapshotId: "current", version: 1, savedAt: "2026-11-08T12:00:00Z", source: "operator" }] } });
}

it("opens exactly one available workbook matching a name supplied by the operator", async () => {
  const libraryId = "synthetic-tracker", name = "Synthetic Tracker";
  const entry = workbookEntry(libraryId, name);
  let entries = [entry];
  const deps = { workbooks: () => ({ catalog: () => entries, read: unused, types: unused }) };
  const exact = fixture("Open the synthetic tracker.", deps), different = fixture("Open a workbook.", deps);
  await assert.rejects(different.invoke({ kind: "workbook", name }), AssistantToolRefusal);
  entries = [entry, { ...entry, libraryId: "duplicate" }];
  await assert.rejects(exact.invoke({ kind: "workbook", name }), AssistantToolRefusal);
  entries = [entry];
  assert.deepEqual(await exact.invoke({ kind: "workbook", name }), { status: "ready" });
  assert.deepEqual(assistantNavigation(exact.context), { kind: "workbook", libraryId });
});

it("requires a standalone mention when catalog workbook names overlap", async () => {
  const shorter = workbookEntry("separations", "Separations"), longer = workbookEntry("separations-tracker", "Separations Tracker");
  const deps = { workbooks: () => ({ catalog: () => [shorter, longer], read: unused, types: unused }) };
  const tracker = fixture("Open the Separations Tracker.", deps);
  await assert.rejects(tracker.invoke({ kind: "workbook", name: shorter.name }), AssistantToolRefusal);
  assert.equal(assistantNavigation(tracker.context), undefined);
  assert.deepEqual(await tracker.invoke({ kind: "workbook", name: longer.name }), { status: "ready" });
  assert.deepEqual(assistantNavigation(tracker.context), { kind: "workbook", libraryId: longer.libraryId });

  const standalone = fixture("Open Separations, the old copy of Separations Tracker.", deps);
  assert.deepEqual(await standalone.invoke({ kind: "workbook", name: shorter.name }), { status: "ready" });
  assert.deepEqual(assistantNavigation(standalone.context), { kind: "workbook", libraryId: shorter.libraryId });

  const partialWord = fixture("Open SeparationsArchive.", deps);
  await assert.rejects(partialWord.invoke({ kind: "workbook", name: shorter.name }), AssistantToolRefusal);
});
