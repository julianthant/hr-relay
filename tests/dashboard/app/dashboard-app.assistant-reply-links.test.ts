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
import { newEditableWorkbook } from "../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js";
import {
  AssistantHistoryOperationSchema, AssistantM1RequestSchema, type AssistantDataTargetSchema, type AssistantReplyPart, type AssistantWorksheetScope,
} from "../../../src/models/dashboard/assistant.js";
import { CrossDateSearchPageSchema } from "../../../src/models/dashboard/search.js";
import { projectWorkbookCompatibility } from "../../../src/models/dashboard/workbook-library.js";
import { encodeSavedWorkbook } from "../../../src/models/dashboard/workbooks.js";
import { importWorkbook } from "../../../src/rules/spreadsheets/workbook-io.js";
import { i9CheckStartWorkflow } from "../../../src/workflows/i9-check-start/workflow.js";
import { chatGptStatusFixture } from "../../support/helpers/chatgpt-status-fixture.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { assistantHistoryServer } from "../../support/helpers/dashboard/assistant-history-server.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { zeroMatchSearchPage } from "../../support/helpers/dashboard/search-page-fixtures.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let closeServer: (() => void) | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver); sessionStorage.clear(); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; closeServer?.(); closeServer = undefined; document.body.replaceChildren(); localStorage.clear(); assistantOpen.set(false); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const CHAT = "11111111-1111-4111-8111-111111111111";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
const [RUN, PERSON] = FIXTURE_DAY_WIRE.queueSurfaces.map(row => row.runId);
const DAY = FIXTURE_DAY_WIRE.day, HASH = "a".repeat(64);
const PREVIOUS_DAY = "2026-08-02";
const BOOK = "separations-tracker", BOOK_NAME = "Separations Tracker";
const OTHER_BOOK = "hiring-tracker", OTHER_BOOK_NAME = "Hiring Tracker";
const BOOKS = [[BOOK, BOOK_NAME], [OTHER_BOOK, OTHER_BOOK_NAME]] as const;
const WORKBOOK_TYPE = { id: "tracker", name: "Tracker", keyFieldId: "eid", fields: ["eid"], defaultWorkbookId: BOOK };
const WORKBOOK_DATE = "2026-10-10T12:00:00Z";
const compatibility = projectWorkbookCompatibility([i9CheckStartWorkflow], BOOKS.map(([libraryId]) => ({
  libraryId, version: 1, origin: { kind: "local" }, removed: false, sheets: [],
})));
const connected = chatGptStatusFixture({ state: "connected", name: "Synthetic", email: "synthetic@example.com", expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });

const link = (label: string, target: object): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "link", label, target } as never] });
const PARTS: AssistantReplyPart[] = [
  link("Open run", { kind: "run", runId: RUN, day: DAY, section: "logs" }),
  link("Open person", { kind: "person", identityRef: { runId: PERSON, inputSchemaHash: HASH, inputFingerprint: HASH } }),
  link("Show in Queue", { kind: "queue", query: { q: "Ortega", scope: "all", facets: {} } }),
];
type Navigation = z.input<typeof AssistantDataTargetSchema>;
type NavigationReply = Navigation | ((message: string, worksheet?: AssistantWorksheetScope) => Navigation);
type HistoryServer = ReturnType<typeof assistantHistoryServer>;

async function assistantResponse(server: HistoryServer, request: { path: string; get: boolean; init: RequestInit | undefined; navigation: NavigationReply | undefined }): Promise<Response | undefined> {
  const { path, get, init, navigation } = request;
  if (path === "/api/v1/assistant/history") {
    if (get) return json(await server.client.assistantHistory());
    assert.ok(typeof init?.body === "string");
    return json(await server.client.assistantHistoryWrite(AssistantHistoryOperationSchema.parse(JSON.parse(init.body))));
  }
  if (get && path.startsWith("/api/v1/assistant/conversations/")) return json(await server.client.assistantConversation(CHAT));
  if (path !== "/api/v1/assistant/respond" || navigation === undefined) return undefined;
  assert.ok(typeof init?.body === "string");
  const input = AssistantM1RequestSchema.parse(JSON.parse(init.body));
  const accepted = server.repository.accept({ ...input, text: input.message, modelText: input.message, subjectRef: input.subjectRef ?? null, attachments: input.attachments ?? [],
    proposalAnswer: null, now: server.now() });
  assert.ok(accepted.state === "accepted");
  const parts: AssistantReplyPart[] = [{ kind: "text", runs: [{ kind: "plain", text: "Opened." }] }];
  const revision = server.repository.settle(accepted, { delivery: "answered", usage, reply: { id: randomUUID(), kind: "answer", parts, modelText: "Opened." } }, server.now());
  assert.ok(revision);
  return json({ kind: "result", result: { state: "answered", reply: { parts, acceptedTurn: accepted.acceptedTurn, usage,
    navigation: typeof navigation === "function" ? navigation(input.message, input.worksheet) : navigation } },
    receipt: { conversationId: CHAT, messageId: input.messageId, ordinal: accepted.ordinal, revision, delivery: "answered" } });
}

function workbookCatalogResponse(path: string, get: boolean): Response | undefined {
  if (!get) return undefined;
  if (path === "/api/v1/workbooks/catalog") return json(BOOKS.map(([libraryId, name]) => ({ libraryId, version: 1, name, updatedAt: WORKBOOK_DATE,
    rowCount: 2, worksheets: [{ id: "sheet-1", name: "Sheet 1" }], metadata: { typeId: "tracker", sharePoint: null }, type: WORKBOOK_TYPE,
    state: { libraryId, revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } })));
  if (path === "/api/v1/workbooks/compatibility") return json(compatibility);
  if (path === "/api/v1/workbooks/types") return json([WORKBOOK_TYPE]);
  if (path === "/api/v1/workbooks/list") return json(BOOKS.map(([libraryId, name]) => ({
    libraryId, name, typeId: WORKBOOK_TYPE.id, version: 1, createdAt: WORKBOOK_DATE, savedAt: WORKBOOK_DATE, rowCount: 2,
    sheets: [{ name: "Sheet 1", headerRow: 1, columns: ["Name", "Employee ID", "Notes"] }],
  })));
  return undefined;
}

function libraryWorkbook(libraryId: string, name: string) {
  const document = newEditableWorkbook();
  const sheet = document.sheets[0], [header, row] = sheet.rows;
  return encodeSavedWorkbook({ libraryId, version: 1, createdAt: WORKBOOK_DATE, savedAt: WORKBOOK_DATE, workbook: { ...document, libraryId, name, sheets: [{
    ...sheet, rows: [header, row, { ...row, id: "row-2" }],
    columnBindings: sheet.columnBindings?.map(binding => binding.fieldId === "roster.notes" ? { ...binding, fieldId: null, basis: "unmapped" } : binding) }] } });
}

async function workbookFileResponse(path: string, get: boolean, beforeSave: ((libraryId: string) => Promise<void> | undefined) | undefined): Promise<Response | undefined> {
  for (const [libraryId, name] of BOOKS) {
    if (get && path === `/api/v1/workbooks/${libraryId}`) return json(libraryWorkbook(libraryId, name));
    if (!get && path === `/api/v1/workbooks/${libraryId}/save`) {
      await beforeSave?.(libraryId);
      return json({ state: "error", code: "WORKBOOK_VERSION_CONFLICT", message: "Read the current version before saving.", retryable: false }, 409);
    }
  }
  return undefined;
}

async function mount(navigation?: NavigationReply, initialSearch = `?day=${DAY}`, beforeSave?: (libraryId: string) => Promise<void> | undefined) {
  const server = assistantHistoryServer();
  closeServer = () => server.close();
  await server.client.assistantHistoryWrite({ operation: "create", conversationId: CHAT, title: "Filed forms" });
  const created = await server.client.assistantConversation(CHAT), now = server.now();
  const accepted = server.repository.accept({ conversationId: CHAT, expectedRevision: created.revision, messageId: randomUUID(), text: "Who?", modelText: "Who?", subjectRef: null, attachments: [], proposalAnswer: null, now });
  assert.ok(accepted.state === "accepted");
  assert.ok(server.repository.settle(accepted, { delivery: "answered", usage, reply: { id: randomUUID(), kind: "answer", parts: PARTS, modelText: "x" } }, now));
  const { app } = createFixtureBff();
  const search = CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1, coverage: { matched: 1, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" },
    results: [{ runId: PERSON, traceId: "pl-120000-0099", workflowId: "person-lookup", partitionDay: DAY, registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" }, state: "done", shape: "single", dryRun: true, priority: "bulk", systems: [],
      runNumber: { state: "absent", reason: "not recorded" }, retryOf: { state: "absent", reason: "first" }, enqueuedAt: `${DAY}T12:00:00Z`, endedAt: { state: "absent", reason: "not recorded" }, match: { field: "run", strength: "exact" },
      metadata: { subject: { state: "unavailable", reason: "not-recorded" }, actor: { state: "unavailable", reason: "not-recorded" }, version: 1, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }] });
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const requestUrl = new URL(String(url));
    const path = requestUrl.pathname, get = (init?.method ?? "GET") === "GET";
    if (path === "/api/v1/settings/chatgpt-account" || path === "/api/v1/settings/chatgpt-account/check") return json(connected);
    if (get && path === "/api/v1/dashboard" && requestUrl.searchParams.get("day") === PREVIOUS_DAY) {
      return json({ ...FIXTURE_DAY_WIRE, day: PREVIOUS_DAY, queueSurfaces: [], attemptHistory: [], monthCounts: [], statusCounts: [], workflowCounts: [] });
    }
    if (get && path === "/api/v1/search") return json(search);
    return (await assistantResponse(server, { path, get, init, navigation })) ?? workbookCatalogResponse(path, get)
      ?? (await workbookFileResponse(path, get, beforeSave)) ?? app.request(url, init);
  } });
  window.history.replaceState(null, "", `/${initialSearch}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }) })));
  await settle();
  await loadLazyPages();
  await act(async () => assistantOpen.set(true)); await settle(); await settle();
  const click = async (label: string) => {
    const anchor = [...host.querySelectorAll<HTMLAnchorElement>("a.reply-link")].find(item => item.textContent === label); assert.ok(anchor, label);
    await act(async () => anchor.click()); await settle();
  };
  const composer = () => {
    const field = host.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    assert.ok(field && !field.disabled, "assistant composer is ready");
    return field;
  };
  async function send(message: string) {
    const field = composer();
    field.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, message);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      const form = field.closest("form"); assert.ok(form);
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle(); await settle();
  }
  return { host, click, composer, send, params: () => new URLSearchParams(window.location.search) };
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

it.each([
  { name: "run Logs", target: { kind: "run", runId: RUN, day: DAY, section: "logs" }, params: { run: RUN, day: DAY, section: "logs" } },
  { name: "person", target: { kind: "person", identityRef: { runId: PERSON, inputSchemaHash: HASH, inputFingerprint: HASH } }, params: { run: PERSON, day: DAY, section: "logs" } },
  { name: "filtered Queue", target: { kind: "queue", query: { q: "" }, filter: "failed" }, view: { queueFilter: ["failed"], search: false } },
  { name: "workbook", target: { kind: "workbook", libraryId: BOOK }, params: { settings: "spreadsheets" }, view: { spreadsheet: BOOK } },
  { name: "day", target: { kind: "day", day: PREVIOUS_DAY }, params: { day: PREVIOUS_DAY } },
  { name: "Spreadsheets", target: { kind: "page", page: "spreadsheets" }, params: { settings: "spreadsheets" }, view: { spreadsheet: null } },
  { name: "Explorer", target: { kind: "page", page: "explorer" }, page: "explore" },
  { name: "Analytics", target: { kind: "page", page: "analytics" }, params: { activity: "" } },
] satisfies readonly { name: string; target: z.input<typeof AssistantDataTargetSchema>; params?: Record<string, string>; view?: Record<string, unknown>; page?: string }[])(
  "opens $name from the fresh reply, once, with focus still in the assistant",
  async test => {
    const mounted = await mount(test.target);
    const push = vi.spyOn(window.history, "pushState");
    await mounted.send(`Open ${test.name}.`);
    for (const [key, value] of Object.entries(test.params ?? {})) assert.equal(mounted.params().get(key), value);
    if (test.view !== undefined) {
      const view = z.record(z.string(), z.unknown()).parse(JSON.parse(mounted.params().get("view") ?? "{}"));
      for (const [key, value] of Object.entries(test.view)) assert.deepEqual(view[key], value);
    }
    if (test.page !== undefined) assert.ok(mounted.params().has(test.page));
    if (test.target.kind === "workbook") {
      const headings = [...mounted.host.querySelectorAll('section[aria-label="Spreadsheets"] :is(h1,h2,h3)')];
      assert.ok(headings.some(heading => heading.textContent === BOOK_NAME), "the exact workbook opens");
    }
    const panel = mounted.host.querySelector<HTMLElement>("#hub-shell-assistant");
    assert.ok(panel && !panel.hidden, "the assistant panel stays open");
    assert.ok(document.activeElement === mounted.composer(), "the composer keeps keyboard focus");
    assert.match(panel.querySelector('[role="log"]')?.textContent ?? "", /Opened\./u);
    assert.equal(push.mock.calls.length, 1);
  });

async function editImportDraft(host: HTMLElement) {
  vi.stubGlobal("Worker", class {
    onmessage?: (event: MessageEvent) => void;
    terminate() {}
    postMessage({ name, data }: { name: string; data: ArrayBuffer }) {
      void importWorkbook(name, data).then(value => this.onmessage?.(new MessageEvent("message", { data: { state: "ready", value } })));
    }
  });
  const sheets = () => host.querySelector('section[aria-label="Spreadsheets"]');
  const draftName = () => sheets()?.querySelector<HTMLInputElement>('input[aria-label="Name"]');
  const bytes = new TextEncoder().encode("Name,Employee ID\nJordan Lee,10800000\n");
  const file = new File([bytes], "April.csv", { type: "text/csv" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const input = sheets()?.querySelector<HTMLInputElement>('input[aria-label="Spreadsheet file"]');
  assert.ok(input);
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  const editor = draftName();
  assert.ok(editor);
  assert.equal(editor.value, "April");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(editor, "April edits");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(draftName()?.value, "April edits");
  return { sheets, draftName };
}
const SPREADSHEETS = `?day=${DAY}&settings=spreadsheets`;
const clickElement = async (element: HTMLElement | null | undefined) => {
  assert.ok(element);
  await act(async () => element.click());
  await settle();
};
it("opens the requested workbook and returns to the active import draft", async () => {
  const mounted = await mount({ kind: "workbook", libraryId: BOOK }, SPREADSHEETS);
  const { sheets, draftName } = await editImportDraft(mounted.host);
  await mounted.send("Open Separations Tracker.");
  assert.equal(sheets()?.querySelector("h1")?.textContent, BOOK_NAME);
  assert.ok(!draftName());
  await clickElement(sheets()?.querySelector<HTMLButtonElement>('nav[aria-label="Breadcrumb"] button'));
  assert.equal(draftName()?.value, "April edits");
  assert.match(sheets()?.textContent ?? "", /Jordan Lee/u);
});

it("keeps the edited import draft across Records and an assistant trip to Analytics", async () => {
  const mounted = await mount({ kind: "page", page: "analytics" }, SPREADSHEETS);
  const { sheets, draftName } = await editImportDraft(mounted.host);
  await clickElement(mounted.host.querySelector<HTMLElement>('a[href="?settings=records"]'));
  assert.ok(sheets() === null);
  await clickElement(mounted.host.querySelector<HTMLElement>('a[href="?settings=spreadsheets"]'));
  assert.equal(draftName()?.value, "April edits");
  await mounted.send("Open Analytics.");
  assert.ok(mounted.params().has("activity"));
  assert.ok(sheets() === null);
  await act(async () => window.history.back());
  await settle();
  assert.equal(mounted.params().get("settings"), "spreadsheets");
  assert.equal(draftName()?.value, "April edits");
  assert.match(sheets()?.textContent ?? "", /Jordan Lee/u);
});

it("opens from the floating button over an open sheet and sends the rows selected there", async () => {
  const sent: (AssistantWorksheetScope | undefined)[] = [];
  const mounted = await mount((_message, worksheet) => {
    sent.push(worksheet);
    return { kind: "workbook", libraryId: BOOK };
  }, SPREADSHEETS);
  await mounted.send(`Open ${BOOK_NAME}.`);
  await act(async () => assistantOpen.set(false));
  const panel = mounted.host.querySelector<HTMLElement>("#hub-shell-assistant");
  assert.ok(panel);
  const closed = () => panel.hidden;
  assert.equal(closed(), true);
  const sheet = () => mounted.host.querySelector('section[aria-label="Spreadsheets"]');
  assert.ok(sheet()?.querySelector("[data-assistant-launcher]") === null, "the sheet has no Assistant button of its own");
  const launcher = mounted.host.querySelector<HTMLButtonElement>("button.assistant-launcher");
  const captured = () => panel.querySelector("[data-worksheet-scope]")?.textContent;
  await clickElement(launcher);
  assert.equal(closed(), false);
  assert.equal(captured(), `All 2 rows in Sheet 1, ${BOOK_NAME}`);
  assert.ok(document.activeElement === mounted.composer(), "the composer takes keyboard focus");
  assert.equal(mounted.params().get("settings"), "spreadsheets");
  assert.equal(sheet()?.querySelector("h1")?.textContent, BOOK_NAME);
  const cells = sheet()?.querySelectorAll<HTMLElement>(".sv2-grid tbody tr:last-child td");
  await act(async () => { cells?.[1]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  assert.equal(captured(), `1 selected row in Sheet 1, ${BOOK_NAME}`);
  await mounted.send("Check these rows.");
  assert.deepEqual(sent.at(-1), { kind: "selected", libraryId: BOOK, sheetId: "sheet-1", version: 1, rowIds: ["row-2"] });
  assert.equal(sheet()?.querySelector("h1")?.textContent, BOOK_NAME);
  await act(async () => { mounted.composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  assert.equal(closed(), true);
  assert.ok(document.activeElement === launcher, "closing returns focus to the floating button");
  await clickElement(launcher);
  assert.equal(closed(), false);
  assert.equal(captured(), `1 selected row in Sheet 1, ${BOOK_NAME}`, "cells selected before opening are named");
});

it.each([false, true])("keeps each workbook's dirty columns until its own Back warning (late save: %s)", async late => {
  const saving = Promise.withResolvers<void>();
  const beforeSave = vi.fn((id: string) => late && id === BOOK ? saving.promise : undefined);
  const navigation = (message: string): Navigation => ({ kind: "workbook", libraryId: message.includes(BOOK_NAME) ? BOOK : OTHER_BOOK });
  const mounted = await mount(navigation, SPREADSHEETS, beforeSave);
  const sheets = () => mounted.host.querySelector('section[aria-label="Spreadsheets"]');
  const heading = () => sheets()?.querySelector("h1")?.textContent;
  const warning = /Discard unsaved column edits/u;
  const back = () => clickElement(sheets()?.querySelector<HTMLButtonElement>('nav[aria-label="Breadcrumb"] button'));
  const changeColumns = async () => {
    const column = (name: string) => sheets()?.querySelector<HTMLButtonElement>(`aside[aria-label="Columns"] button[aria-label="Employee ID column, ${name}"]`);
    await vi.waitFor(() => assert.ok(column("Employee ID")));
    await clickElement(column("Employee ID"));
    const notes = () => [...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-content"][data-open] [role="menuitemradio"]')]
      .find(item => item.textContent?.trim().startsWith("Notes"));
    await vi.waitFor(() => assert.ok(notes()));
    await clickElement(notes());
    assert.ok(column("Notes"));
  };
  await mounted.send(`Open ${OTHER_BOOK_NAME}.`);
  assert.equal(heading(), OTHER_BOOK_NAME);
  await changeColumns();
  await mounted.send(`Open ${BOOK_NAME}.`);
  assert.equal(heading(), BOOK_NAME);
  await changeColumns();
  assert.deepEqual(beforeSave.mock.calls, [[OTHER_BOOK], [BOOK]]);
  await back();
  assert.equal(heading(), BOOK_NAME);
  if (!late) assert.match(document.body.textContent ?? "", warning);

  await mounted.send(`Open ${OTHER_BOOK_NAME}.`);
  assert.equal(heading(), OTHER_BOOK_NAME);
  await act(async () => saving.resolve());
  await settle();
  if (late) assert.doesNotMatch(document.body.textContent ?? "", warning);
  await back();
  assert.equal(heading(), OTHER_BOOK_NAME);
  assert.ok(sheets()?.querySelector('button[aria-label="Employee ID column, Notes"]'));
  await clickElement([...document.body.querySelectorAll<HTMLElement>("button")].find(button => button.textContent === "Discard edits"));
  assert.equal(heading(), "Spreadsheets");
  await mounted.send(`Open ${BOOK_NAME}.`);
  assert.equal(heading(), BOOK_NAME);
  assert.ok(sheets()?.querySelector('button[aria-label="Employee ID column, Notes"]'));
  const page = (section: string) => clickElement(mounted.host.querySelector<HTMLElement>(`a[href="?settings=${section}"]`));
  await page("spreadsheets");
  assert.equal(heading(), BOOK_NAME);
  assert.match(document.body.textContent ?? "", warning);
  await clickElement([...document.body.querySelectorAll<HTMLElement>("button")].find(button => button.textContent === "Discard edits"));
  assert.equal(heading(), "Spreadsheets");
  await mounted.send(`Open ${OTHER_BOOK_NAME}.`);
  await page("records");
  await page("spreadsheets");
  assert.equal(heading(), "Spreadsheets");
});

it("reads the chat again without reopening its last destination", async () => {
  const target = { kind: "day", day: PREVIOUS_DAY } as const;
  const first = await mount(target);
  await first.send("Open August 2.");
  assert.equal(first.params().get("day"), target.day);
  await act(async () => window.history.back());
  await settle();
  assert.equal(first.params().get("day"), DAY);
  await act(async () => assistantOpen.set(false));
  await act(async () => assistantOpen.set(true));
  await settle();
  const push = vi.spyOn(window.history, "pushState");
  const history = first.host.querySelector<HTMLButtonElement>('#hub-panel-assistant [aria-label="History"]');
  assert.ok(history);
  await act(async () => history.click());
  const chat = first.host.querySelector<HTMLButtonElement>(".hub-chat-open");
  assert.ok(chat);
  await act(async () => chat.click());
  await settle();
  assert.equal(push.mock.calls.length, 0);
  assert.equal(first.params().get("day"), DAY);
});
