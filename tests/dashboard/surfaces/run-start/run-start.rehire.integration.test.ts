// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { projectWorkflowStartSteps } from "../../../../src/backend/runs/queries/bootstrap.js";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../../src/dashboard/app/workflow-sources.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { BOUNDED_READ_ATTEMPTS, BOUNDED_READ_BUDGET_MS, SETTINGS_READ_DEADLINE_MS } from "../../../../src/dashboard/client/read-deadline.js";
import { useDashboardClient } from "../../../../src/dashboard/state/client-context-model.js";
import { useWorkbookSession } from "../../../../src/dashboard/state/spreadsheet-wiring-adapter.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { StartCommandResultWireSchema } from "../../../../src/models/dashboard/start-command-result.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest, type StartPlanWire } from "../../../../src/models/dashboard/start-plan.js";
import { ONBOARDING_ROSTER_FIELDS } from "../../../../src/models/workflows/onboarding/roster.js";
import { CommandAuditRecordSchema, CommandResultSchema, DashboardCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { syntheticOnboarding } from "../../../support/fixtures/onboarding-module.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { chooseReference } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { JOURNEY_HIRE_EMAIL } from "../../../support/helpers/onboarding-journey-data.js";

const steps = projectWorkflowStartSteps(syntheticOnboarding.descriptor);
const capturedAt = "2026-08-03T17:30:00.000Z";
const queueDay = searchPartitionDay(new Date(capturedAt));
const world = createRunJourneyWorld("synthetic-onboarding");
afterEach(world.cleanup, 60_000);
type Session = Awaited<ReturnType<typeof world.open>>;

const dialog = () => document.querySelector('[role="dialog"]');
const message = () => dialog()?.textContent ?? "";
const start = () => buttonsIn(document).find(node => node.closest('[role="dialog"]') && node.textContent === "Start live run");
const uncertain = "The run may have started, check the Queue first";

const savedRows = () => [...dialog()?.querySelectorAll('table[aria-label="Saved spreadsheet rows"] tbody tr') ?? []].map(row => row.textContent);
const hireRow = `People · Row 2${JOURNEY_HIRE_EMAIL}`;

async function chooseRehire(relay: Pick<Session, "press" | "waitFor">) {
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^Onboarding$/u);
  const mode = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="radio"][name^="Hire mode-"][value="rehire"]'), "Rehire");
  await act(async () => { mode.click(); });
  return mode;
}

async function pickHireRoster(relay: Pick<Session, "waitFor">) {
  await relay.waitFor(() => buttonsIn(document).find(node => node.textContent === "Add spreadsheet" && !node.disabled), "the saved roster picker");
  await chooseReference("Hire roster");
}

async function chooseHireRoster(relay: Pick<Session, "press" | "waitFor">, firstRow = hireRow) {
  const mode = await chooseRehire(relay);
  await pickHireRoster(relay);
  await relay.waitFor(() => savedRows()[0] === firstRow ? true : undefined, "the saved hire row");
  assert.ok(mode.isConnected && mode.checked);
}

async function reviewRehire(relay: Pick<Session, "show" | "press" | "waitFor" | "client">) {
  await relay.show(undefined, undefined, queueDay);
  await chooseHireRoster(relay);
  await relay.press(dialog, /^Next$/u);
  await relay.waitFor(() => start()?.disabled === false ? true : undefined, "Start live run for Rehire");
  assert.doesNotMatch(message(), /The run may have started/u);
  const session = await relay.client.readProfileSession();
  assert.ok(session.state === "active");
  return session;
}

function tracePlans() {
  const send = globalThis.fetch;
  const requests: StartPlanRequest[] = [];
  const plans: StartPlanWire[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path !== "/api/v1/start-plans" || init?.method !== "POST") return send(url, init);
    assert.ok(typeof init.body === "string");
    requests.push(StartPlanRequestSchema.parse(JSON.parse(init.body)));
    const response = await send(url, init);
    plans.push(StartPlanWireSchema.parse(await response.clone().json()));
    return response;
  });
  return { requests, plans };
}

function loseFirstStartReply() {
  const { requests, plans } = tracePlans();
  const send = globalThis.fetch;
  const commands: string[] = [];
  const reads: string[] = [];
  const release = Promise.withResolvers<void>();
  let recorded = false;
  let applied = false;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path === "/api/v1/commands" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const command = DashboardCommandRequestSchema.parse(JSON.parse(init.body));
      if (command.family !== "start") return send(url, init);
      commands.push(command.commandId);
      const response = await send(url, init);
      if (commands.length === 1) {
        const result = CommandResultSchema.parse(await response.json());
        applied = result.state === "applied" && result.commandId === command.commandId;
        throw new TypeError("Lost Start reply");
      }
      return response;
    }
    if (path.startsWith("/api/v1/start-commands/")) {
      reads.push(decodeURIComponent(path.slice("/api/v1/start-commands/".length)));
      const response = await send(url, init);
      const receipt = StartCommandResultWireSchema.parse(await response.clone().json());
      if (reads.length === 1) {
        recorded = receipt.state === "recorded" && receipt.result.state === "applied" && receipt.request.commandId === commands[0];
        await release.promise;
      }
      return response;
    }
    return send(url, init);
  });
  return { commands, reads, requests, plans, applied: () => applied, recorded: () => recorded, release: release.resolve };
}

function assertQueued(stored: Session["stored"], runId: string) {
  assert.deepEqual(stored.runs(), [{ runId, state: "queued", outcome: null }]);
  assert.deepEqual(stored.startOutcomes(), [{ workflow: "onboarding", state: "applied", code: null }]);
  assert.equal(stored.writeIntents(), 0);
  assert.deepEqual(stored.writeAttempts(), []);
}

it.each(["a new", "the same"] as const)("refuses the same Rehire in %s dashboard session without replaying a lost Start", async session => {
  const first = await world.open(undefined, capturedAt);
  first.worker.removeDuoSetup();
  const roster = await first.importSpreadsheet({ name: "Hire roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS,
    rows: [[JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null]] });
  const trace = loseFirstStartReply();
  try {
    const before = await reviewRehire(first);
    await first.press(dialog, /^Start live run$/u);
    await first.waitFor(() => trace.recorded() && message().includes(uncertain) ? true : undefined, "the recorded receipt and unanswered Start notice");
    assert.ok(trace.applied());
    assert.equal(start()?.disabled, true);
    assert.equal(trace.commands.length, 1);
    assert.deepEqual([...trace.reads], [...trace.commands]);
    const [request] = trace.requests;
    assert.ok(request);
    assert.deepEqual(request.submissions, [{ email: JOURNEY_HIRE_EMAIL, mode: "rehire" }]);
    assert.deepEqual(request.workbookReferences, [{ ...roster, selectedRow: { sheetId: roster.sheetId, rowId: "row-2" } }]);
    assert.deepEqual(request.selectedStepKeys, steps.filter(step => step.includedByDefault).map(step => step.key));
    assert.equal(request.dryRun, false);
    const [plan] = trace.plans;
    assert.ok(plan);
    assert.equal(plan.planned.length, 1);
    assert.deepEqual(plan.refused, []);
    const receipts = first.stored.startReceipts();
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.ok(receipt);
    assert.deepEqual(trace.commands, [receipt.commandId]);
    assert.equal([...trace.plans].length, 1);
    const audit = CommandAuditRecordSchema.parse(JSON.parse(receipt.payload));
    assert.ok(audit.request.family === "start");
    assert.equal(audit.request.commandId, receipt.commandId);
    assert.equal(audit.result.state, "applied");
    assert.equal(audit.request.target.startPlanId, plan.startPlanId);
    const runId = singleAppliedRunId(audit.result);
    assertQueued(first.stored, runId);

    const fresh = session === "a new" ? await first.restart() : first;
    if (session === "a new") trace.release();
    const after = await reviewRehire(fresh);
    assert.equal(after.profileId, before.profileId);
    if (session === "a new") assert.ok(after.epoch > before.epoch);
    else {
      assert.equal(after.epoch, before.epoch);
      await act(async () => { trace.release(); });
      assert.equal(start()?.disabled, false);
      assert.ok(!message().includes(uncertain));
    }
    assert.deepEqual([...trace.reads], [receipt.commandId]);
    assert.deepEqual([...trace.commands], [receipt.commandId]);
    assert.equal([...trace.plans].length, 1);
    await fresh.press(dialog, /^Start live run$/u);
    await fresh.waitFor(() => message().includes(`People · Row 2: ${JOURNEY_HIRE_EMAIL} already has a run in progress`) ? true : undefined, "the active Rehire refusal");
    assert.equal(start()?.disabled, true);
    assert.doesNotMatch(message(), /The run may have started/u);
    await fresh.press(dialog, /^Go to queue$/u);
    await fresh.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    const workflows = () => document.querySelector('nav[aria-label="Workflows"]');
    await fresh.press(workflows, /^Onboarding$/u);
    await fresh.waitFor(() => workflows()?.querySelector('button[aria-label="Onboarding"][aria-current="page"]'), "Onboarding selected in the Workflow rail");
    await fresh.waitFor(() => document.querySelector(`section[aria-label="Queue"] [data-demo-row-id="${runId}"]`), "the original Rehire in the Queue");
    assert.deepEqual(trace.requests, [request, request]);
    assert.equal(trace.plans.length, 2);
    const refusal = trace.plans[1];
    assert.ok(refusal);
    assert.notEqual(refusal.startPlanId, plan.startPlanId);
    assert.deepEqual(refusal.planned, []);
    assert.deepEqual(refusal.refused, [{ entry: 1, code: "active-run-exists", message: "This item already has an active run" }]);
    assert.deepEqual(trace.commands, [receipt.commandId]);
    assert.deepEqual(trace.reads, [receipt.commandId]);
    assert.deepEqual(fresh.stored.startReceipts(), receipts);
    assertQueued(fresh.stored, runId);
  } finally {
    trace.release();
  }
}, 180_000);

function RefreshCatalog() {
  const library = useWorkbookSession(useDashboardClient());
  return createElement("button", { onClick: () => void library.refreshCatalog() }, "Refresh catalog");
}
const refreshableComposition = { ...PRODUCT_WORKFLOW_COMPOSITION, harness: { Host: RefreshCatalog } };
const worksheetChoices = () => [...document.querySelectorAll('[aria-label="Hire roster worksheets"] [role="menuitemcheckbox"]')];
const NEWER_EMAIL = "newer@example.test";
type Roster = Awaited<ReturnType<Session["importSpreadsheet"]>>;

async function saveNewerWorksheet(client: Session["client"], roster: Roster) {
  const { version, workbook } = await client.workbookOpen(roster.libraryId);
  const [people] = workbook.sheets;
  const [header, hire] = people.rows;
  const newer = { ...people, id: "newer", name: "New intake",
    rows: [header, { ...hire, cells: [{ value: NEWER_EMAIL }, ...hire.cells.slice(1)] }] };
  const changed = await client.workbookSave(roster.libraryId, version, { ...workbook, sheets: [people, newer] });
  assert.equal(changed.version, roster.expectedVersion + 1);
  const compatible = (await client.workbookCompatibility()).workflows.find(flow => flow.workflowId === "onboarding");
  assert.deepEqual(compatible?.sources.map(source => source.sheetName), ["People", "New intake"]);
  return changed.version;
}

async function readWorksheetMenu(relay: Pick<Session, "press" | "waitFor">, trigger: RegExp) {
  await relay.press(dialog, trigger);
  const choices = worksheetChoices().map(choice => [choice.textContent, choice.getAttribute("aria-checked")]);
  const search = document.querySelector('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await relay.waitFor(() => worksheetChoices().length === 0 ? true : undefined, "the worksheet menu to close");
  return choices;
}

async function startSavedHire(relay: Pick<Session, "press" | "waitFor" | "stored">, trace: ReturnType<typeof tracePlans>,
  { roster, name, email }: Readonly<{ roster: Roster; name: string; email: string }>) {
  await relay.press(dialog, /^Next$/u);
  await relay.press(dialog, /^Start live run$/u);
  await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
  assert.deepEqual(trace.requests.map(request => [request.submissions, request.workbookReferences]), [[
    [{ email, mode: "rehire" }],
    [{ ...roster, selectedRow: { sheetId: roster.sheetId, rowId: "row-2" } }],
  ]]);
  assert.deepEqual(trace.plans.flatMap(plan => plan.planned).map(planned => planned.workbookReferences?.map(reference => [reference.version, reference.worksheets])),
    [[[roster.expectedVersion, [{ sheetId: roster.sheetId, name }]]]]);
  const [run] = relay.stored.runs();
  assert.ok(run);
  assertQueued(relay.stored, run.runId);
}

it("starts a fresh Rehire from the newest worksheet when two compatible worksheets are already saved", async () => {
  const relay = await world.open(undefined, capturedAt);
  relay.worker.removeDuoSetup();
  const roster = await relay.importSpreadsheet({ name: "Hire roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS,
    rows: [[JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null]] });
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const expectedVersion = await saveNewerWorksheet(relay.client, roster);
  const trace = tracePlans();
  const newerRow = `New intake · Row 2${NEWER_EMAIL}`;
  await relay.show(undefined, undefined, queueDay);
  await chooseHireRoster(relay, newerRow);
  assert.deepEqual(await readWorksheetMenu(relay, /^Hire roster worksheets, New intake$/u), [["New intake", "true"], ["People", "false"]]);
  assert.deepEqual(savedRows(), [newerRow]);
  await startSavedHire(relay, trace, { roster: { ...roster, sheetId: "newer", expectedVersion }, name: "New intake", email: NEWER_EMAIL });
}, 180_000);

it("keeps the first default worksheet, its rows and its plan when a newer worksheet becomes compatible before Start", async () => {
  const relay = await world.open(undefined, capturedAt);
  const { client } = relay;
  relay.worker.removeDuoSetup();
  const roster = await relay.importSpreadsheet({ name: "Hire roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS,
    rows: [[JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null]] });
  const trace = tracePlans();
  const screen = createDashboardAppMount();
  try {
    window.history.replaceState(null, "", `/?day=${queueDay}`);
    await screen.mountSurface(client, createElement(DashboardApp, { workflowComposition: () => refreshableComposition }));
    await loadLazyPages();
    await chooseHireRoster(relay);

    const expectedVersion = await saveNewerWorksheet(client, roster);
    await relay.press(() => document, /^Refresh catalog$/u);
    assert.deepEqual(await readWorksheetMenu(relay, /^Hire roster worksheets, People$/u), [["New intake", "false"], ["People", "true"]]);
    await relay.waitFor(() => buttonsIn(document).find(node => node.textContent === "Next" && !node.disabled), "the saved rows to be read again");
    assert.deepEqual(savedRows(), [hireRow]);

    await startSavedHire(relay, trace, { roster: { ...roster, expectedVersion }, name: "People", email: JOURNEY_HIRE_EMAIL });
  } finally {
    await screen.dispose();
  }
}, 180_000);

const READ_RETRY_WAITS_MS = BOUNDED_READ_BUDGET_MS - BOUNDED_READ_ATTEMPTS * SETTINGS_READ_DEADLINE_MS;

function holdFirstRowsRead(origin: string, libraryId: string) {
  const rowsPath = `/api/v1/workbooks/${encodeURIComponent(libraryId)}`;
  const reads: (AbortSignal | null | undefined)[] = [];
  const starts: string[] = [];
  const diagnostics: string[] = [];
  const release = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<void>();
  const client = createDashboardClient({ baseUrl: origin, surface: () => "queue", fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    if (/^\/api\/v1\/(?:start-plans|commands)(?:\/|$)/u.test(pathname)) {
      starts.push(pathname);
      throw new TypeError("This journey never starts a run");
    }
    if (pathname === "/api/v1/debug/errors" && typeof init?.body === "string") diagnostics.push(init.body);
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    const rowsRead = pathname === rowsPath && search === "" && (init?.method ?? "GET") === "GET";
    if (!rowsRead || reads.push(init?.signal) > 1) return fetch(url, { ...init, headers });
    await release.promise;
    const busy = Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic busy spreadsheet", retryable: true }, { status: 503 });
    const json = busy.json.bind(busy);
    busy.json = () => json().finally(() => decoded.resolve());
    return busy;
  } });
  return { client, reads, starts, decoded: decoded.promise, release: release.resolve,
    rowDiagnostics: () => diagnostics.filter(body => /workbook/iu.test(body)) };
}

it("cancels the saved rows read when Start closes before the rows arrive and reads them again on reopen", async () => {
  const relay = await world.open(undefined, capturedAt);
  relay.worker.removeDuoSetup();
  const roster = await relay.importSpreadsheet({ name: "Hire roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS,
    rows: [[JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null]] });
  const held = holdFirstRowsRead(relay.origin, roster.libraryId);
  const screen = createDashboardAppMount();
  try {
    window.history.replaceState(null, "", `/?day=${queueDay}`);
    await screen.mountSurface(held.client, createElement(DashboardApp));
    await loadLazyPages();
    await chooseRehire(relay);
    await pickHireRoster(relay);
    const pending = await relay.waitFor(() => held.reads[0], "the saved rows read");
    assert.equal(held.reads.length, 1);
    assert.equal(pending.aborted, false);
    assert.deepEqual(savedRows(), []);

    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    assert.equal(pending.aborted, true, "closing Start cancels its pending saved rows read");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      held.release();
      await held.decoded;
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_RETRY_WAITS_MS); });
    vi.useRealTimers();
    assert.equal(held.reads.length, 1);
    assert.ok(dialog() === null, "Start stays closed after the late saved rows reply");
    assert.doesNotMatch(document.body.textContent ?? "", /Could not read/u);
    assert.deepEqual(held.rowDiagnostics(), []);

    const mode = await chooseRehire(relay);
    await relay.waitFor(() => savedRows()[0] === hireRow ? true : undefined, "the saved hire row after reopening");
    assert.ok(mode.isConnected && mode.checked);
    assert.deepEqual(savedRows(), [hireRow]);
    assert.doesNotMatch(message(), /Could not read/u);
    assert.equal(held.reads.length, 2);
    assert.equal(held.reads[1]?.aborted, false);
    assert.deepEqual(held.rowDiagnostics(), []);
    assert.deepEqual(held.starts, []);
    assert.deepEqual([relay.stored.startReceipts(), relay.stored.startOutcomes(), relay.stored.runs()], [[], [], []]);
    assert.deepEqual([relay.stored.writes(), relay.stored.writeAttempts()], [[], []]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    vi.useRealTimers();
    held.release();
    await screen.dispose();
  }
}, 180_000);
