// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { z } from "zod";
import { afterEach, beforeEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { assistantOpen } from "../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import type { AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { CrossDateSearchPageSchema } from "../../../src/models/dashboard/search.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { assistantHistoryServer } from "../../support/helpers/dashboard/assistant-history-server.js";
import { zeroMatchSearchPage } from "../../support/helpers/dashboard/search-page-fixtures.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver); sessionStorage.clear(); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); localStorage.clear(); assistantOpen.set(false); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const CHAT = "11111111-1111-4111-8111-111111111111";
const NOW = new Date().toISOString(), LATER = new Date(Date.now() + 86_400_000).toISOString();
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
const [RUN, PERSON] = FIXTURE_DAY_WIRE.queueSurfaces.map(row => row.runId);
const DAY = FIXTURE_DAY_WIRE.day, HASH = "a".repeat(64);

const link = (label: string, target: object): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "link", label, target } as never] });
const PARTS: AssistantReplyPart[] = [
  link("Open run", { kind: "run", runId: RUN, day: DAY, section: "logs" }),
  link("Open person", { kind: "person", identityRef: { runId: PERSON, inputSchemaHash: HASH, inputFingerprint: HASH } }),
  link("Show in Queue", { kind: "queue", query: { q: "Ortega", scope: "all", facets: {} } }),
];

async function mount() {
  const server = assistantHistoryServer();
  await server.client.assistantHistoryWrite({ operation: "create", conversationId: CHAT, title: "Filed forms" });
  const created = await server.client.assistantConversation(CHAT), now = server.now();
  const accepted = server.repository.accept({ conversationId: CHAT, expectedRevision: created.revision, messageId: randomUUID(), text: "Who?", modelText: "Who?", subjectRef: null, attachments: [], proposalAnswer: null, now });
  assert.ok(accepted.state === "accepted");
  assert.ok(server.repository.settle(accepted, { delivery: "answered", usage, reply: { id: randomUUID(), kind: "answer", parts: PARTS, modelText: "x" } }, now));
  const conversation = await server.client.assistantConversation(CHAT);
  const history = { chats: [{ id: CHAT, title: "Filed forms", revision: conversation.revision, createdAt: NOW, expiresAt: LATER }], selectedId: CHAT, needsYou: 0 };
  const { app } = createFixtureBff();
  const search = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1, coverage: { matched: 1, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" },
    results: [{ runId: PERSON, traceId: "pl-120000-0099", workflowId: "person-lookup", partitionDay: DAY, registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" }, state: "done", shape: "single", dryRun: true, priority: "bulk", systems: [],
      runNumber: { state: "absent", reason: "not recorded" }, retryOf: { state: "absent", reason: "first" }, enqueuedAt: `${DAY}T12:00:00Z`, endedAt: { state: "absent", reason: "not recorded" }, match: { field: "run", strength: "exact" },
      metadata: { subject: { state: "unavailable", reason: "not-recorded" }, actor: { state: "unavailable", reason: "not-recorded" }, version: 1, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }] });
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname, get = (init?.method ?? "GET") === "GET";
    if (get && path === "/api/v1/assistant/history") return json(history);
    if (get && path.startsWith("/api/v1/assistant/conversations/")) return json(conversation);
    if (get && path === "/api/v1/search") return json(search);
    return app.request(url, init);
  } });
  window.history.replaceState(null, "", `/?day=${DAY}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }) })));
  await settle();
  await act(async () => assistantOpen.set(true)); await settle(); await settle();
  const click = async (label: string) => {
    const anchor = [...host.querySelectorAll<HTMLAnchorElement>("a.reply-link")].find(item => item.textContent === label); assert.ok(anchor, label);
    await act(async () => anchor.click()); await settle();
  };
  return { click, params: () => new URLSearchParams(window.location.search) };
}

it("opens a run link in that run's Logs", async () => {
  const view = await mount();
  await view.click("Open run");
  assert.equal(view.params().get("run"), RUN); assert.equal(view.params().get("day"), DAY); assert.equal(view.params().get("section"), "logs");
});

it("opens a person link in the Logs of its run, with the day taken from search", async () => {
  const view = await mount();
  await view.click("Open person");
  assert.equal(view.params().get("run"), PERSON); assert.equal(view.params().get("day"), DAY); assert.equal(view.params().get("section"), "logs");
});

it("opens a Queue link in the search palette with its query", async () => {
  const view = await mount();
  await view.click("Show in Queue");
  const route = z.object({ search: z.boolean(), searchQuery: z.string() }).parse(JSON.parse(view.params().get("view") ?? "{}"));
  assert.equal(route.search, true); assert.equal(route.searchQuery, "Ortega");
});
