// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { SETTINGS_READ_DEADLINE_MS } from "../../../src/dashboard/client/read-deadline.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { RerunValuesResponseSchema, type RerunValuesRefusalCode } from "../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../src/models/dashboard/start-plan.js";
import { StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { completedOcrFixture, descriptor, failedOcrFixture, ORIGINAL_ROSTER_REFERENCES, PLANNED_ROSTER_REFERENCES, ROSTER_READS, selectiveOcrRetryFixture, SOURCE_PDF } from "../../support/fixtures/dashboard/standalone-ocr-roster.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { dialogFixtures } from "../../support/helpers/dashboard/run-start-dialog-fixtures.js";
import { detail } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { streamingRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const fixtures = dialogFixtures();
const SAMPLE_REASON = "This sample dashboard is read-only.";
const ROSTER_REFUSAL = "Rerun requires the original roster snapshot, which could not be verified.";
const click = (target: HTMLElement) => act(async () => { target.click(); });
const currentDialog = () => {
  const dialog = document.querySelector<HTMLElement>(".launch-dialog");
  assert.ok(dialog);
  return dialog;
};

function button(scope: ParentNode, name: string) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")]
    .find(candidate => candidate.getAttribute("aria-label") === name || candidate.textContent?.trim() === name);
  assert.ok(found, `Missing ${name}`);
  return found;
}

function planFor(input: unknown, mode: Mode) {
  const request = StartPlanRequestSchema.parse(input);
  const plan = fixtures.planResponse("5a000000-0000-4000-8000-000000000001");
  return StartPlanWireSchema.parse({ ...plan, workflowId: request.workflowId, expiresAt: "2026-12-31T00:00:00Z",
    planned: mode === "saved" ? plan.planned.map(entry => ({ ...entry, workbookReferences: PLANNED_ROSTER_REFERENCES })) : plan.planned,
    rerun: { source: request.rerunSource, warnings: [], warningDigest: fixtures.HASH, acknowledgment: request.warningAcknowledgment } });
}

type Entry = "Queue" | "Logs";
type Mode = "saved" | "none";
type SourceRefusal = Extract<RerunValuesRefusalCode, "source-invalid" | "source-stale">;
type OcrFixture = ReturnType<typeof completedOcrFixture> & Partial<Pick<ReturnType<typeof selectiveOcrRetryFixture>, "retryReads">> & {
  sourceRead?: (url: string, signal: AbortSignal | null | undefined) => Promise<Response> | undefined;
  retryResult?: (url: string, init: RequestInit | undefined) => Response;
};

function rerunValuesResponse(code: SourceRefusal | undefined, snapshot: OcrFixture["snapshot"]) {
  if (code === undefined) return Response.json({ state: "available", snapshot });
  return Response.json(RerunValuesResponseSchema.parse({ state: "refused", code }), { status: 409 });
}

function fixtureClient(entry: Entry, mode: Mode, sample: boolean, fixture: OcrFixture & { refusal: SourceRefusal | undefined }) {
  const { profile, row, source, snapshot, refusal, retryReads, sourceRead, retryResult } = fixture;
  const { app } = createFixtureBff({ profile });
  const retryPosts: unknown[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/v1/start-plans" && init?.method === "POST") {
      return Response.json(planFor(await new Request(url, init).json(), mode));
    }
    if (retryReads !== undefined && pathname === "/api/v1/commands" && init?.method === "POST") {
      const request: unknown = await new Request(url, init).json();
      retryPosts.push(request);
      return Response.json(await retryReads.executeCommand(request));
    }
    if (retryResult !== undefined && pathname.endsWith("/retry-result")) return retryResult(url, init);
    if (pathname !== `/api/v1/runs/${source.runId}/rerun-values`) return app.request(url, init);
    const code = searchParams.get("expectedVersion") === String(source.expectedVersion) ? refusal : "source-stale";
    return sourceRead?.(url, init?.signal) ?? rerunValuesResponse(code, snapshot);
  } });
  const reruns = vi.fn((input: unknown) => transport.rerunValues(input));
  const plans = vi.fn((input: unknown) => transport.submitStartPlan(input));
  const upload = vi.fn<DashboardClient["uploadOcrSource"]>(async () => { throw new Error("Rerun attempted a new upload"); });
  const sent = vi.fn<DashboardClient["executeCommand"]>(retryReads !== undefined ? transport.executeCommand.bind(transport) : async input => CommandResultSchema.parse({
    state: "rejected", code: "invalid-state", message: "Synthetic command refusal", commandId: CommandRequestSchema.parse(input).commandId,
  }));
  const runDetail = vi.fn<DashboardClient["runDetail"]>(retryReads?.runDetail ?? (async () => detail({ row, workflowLabel: descriptor.label })));
  const warnings = vi.fn<DashboardClient["previewRerunWarnings"]>(async input => RerunWarningWireSchema.parse({
    workflowId: row.workflowId, rerun: { source: RerunWarningRequestSchema.parse(input).source, warnings: [], warningDigest: fixtures.HASH },
  }));
  const client: DashboardClient = { ...transport, ...(mode === "saved" ? ROSTER_READS : {}),
    ...(sample ? { environment: async () => ({ kind: "installed", profile: "development", scenario: "everyday" }) } : {}),
    readPreflight: async () => sample ? { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON } : fixtures.READY,
    checkChatGptAccount: async () => FIXTURE_CHATGPT_OCR_AVAILABLE,
    runDetail, ...(retryReads === undefined ? {} : { runSection: retryReads.runSection }),
    subscribeDay(input) {
      const frame = input.day === profile.day.day ? profile.day : DashboardDayWireSchema.parse({
        ...profile.day, day: input.day, queueSurfaces: [], attemptHistory: [], statusCounts: [], workflowCounts: [], monthCounts: [],
      });
      input.onDay(frame); input.onState({ state: "live" });
      return entry === "Logs" || retryReads !== undefined ? streamingRunPanel(input, client) : { select() {}, close() {} };
    },
    rerunValues: reruns, submitStartPlan: plans, executeCommand: sent, previewRerunWarnings: warnings, uploadOcrSource: upload,
  };
  return { client, reruns, plans, sent, warnings, upload, runDetail, retryPosts };
}

async function openRerun(entry: Entry, runId: string) {
  if (entry === "Queue") {
    const workflow = await vi.waitFor(() => {
      const navigation = document.querySelector('nav[aria-label="Workflows"]');
      assert.ok(navigation);
      return button(navigation, descriptor.label);
    });
    await click(workflow);
    assert.equal(workflow.getAttribute("aria-current"), "page");
    const row = await vi.waitFor(() => {
      const found = document.querySelector(`[aria-label="Queue"] [data-demo-row-id="${runId}"]`);
      assert.ok(found, `Missing ${descriptor.label} row for ${runId}`);
      return found;
    });
    assert.equal(row.querySelector('button[aria-label="Retry"]'), null);
    const rerun = button(row, "Rerun");
    assert.equal(rerun.disabled, false);
    await click(rerun);
    return;
  }
  await click(await vi.waitFor(() => button(document.body, "More actions")));
  const menuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun");
  assert.ok(menuItem);
  await click(menuItem);
}

function mountOcr(entry: Entry, mode: Mode, sample: boolean, evidence?: Parameters<typeof completedOcrFixture>[1]) {
  return mountOcrFixture(entry, mode, sample, completedOcrFixture(mode, evidence));
}

async function mountOcrFixture(entry: Entry, mode: Mode, sample: boolean, fixture: OcrFixture & { refusal?: SourceRefusal }) {
  const world = await mountOcrSurface(entry, mode, sample, fixture);
  await openRerun(entry, fixture.source.runId);
  return world;
}

async function mountOcrSurface(entry: Entry, mode: Mode, sample: boolean, fixture: OcrFixture & { refusal?: SourceRefusal }) {
  const world = fixtureClient(entry, mode, sample, { ...fixture, refusal: fixture.refusal });
  const { day } = fixture.profile;
  const { runId } = fixture.source;
  const selection = entry === "Logs" ? `&run=${runId}&section=logs` : "";
  window.history.replaceState(null, "", `/?day=${day.day}${selection}`);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client: world.client,
    children: createElement(EnvironmentLabel, null, createElement(DashboardApp)) })));
  await vi.waitFor(() => assert.ok(document.querySelector('[aria-label="Runtime profile"]')));
  return { ...world, source: fixture.source };
}

const cases = [["Queue", "none", false], ["Queue", "saved", false], ["Logs", "none", false], ["Logs", "saved", false],
  ["Queue", "none", true], ["Logs", "saved", true]] as const;

it.each(cases)("%s reviews completed OCR with mode %s before Start (sample = %s)", async (entry, mode, sample) => {
  const { source, reruns, plans, warnings, sent, upload } = await mountOcr(entry, mode, sample);
  const label = mode === "saved" ? "Saved roster" : "No roster";
  const next = await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.ok(dialog.textContent?.includes(label));
    const next = button(dialog, "Next");
    assert.equal(next.disabled, false);
    return next;
  });
  assert.deepEqual(reruns.mock.calls, [[source]]);
  await click(next);
  await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.ok(dialog.textContent?.includes(label));
    assert.equal(button(dialog, "Start run").disabled, sample || mode === "saved");
  });
  if (sample) assert.ok(currentDialog().textContent?.includes(SAMPLE_REASON));
  if (mode === "saved") assert.ok(currentDialog().textContent?.includes(ROSTER_REFUSAL));
  await act(async () => currentDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
  assert.equal(currentDialog().querySelector('[aria-label="Plan"]'), null);
  if (sample || mode === "saved") return;
  await click(button(currentDialog(), "Start run"));
  await vi.waitFor(() => assert.equal(sent.mock.calls.length, 1));
  assert.equal(plans.mock.calls.length, 1);
  const request = StartPlanRequestSchema.parse(plans.mock.calls[0]?.[0]);
  assert.equal(request.rerunSource?.runId, source.runId);
  assert.equal(request.rerunSource?.expectedVersion, source.expectedVersion);
  assert.equal(request.rerunSource?.intent, "rerun");
  assert.equal(CommandRequestSchema.parse(sent.mock.calls[0]?.[0]).type, "start-run");
  assert.equal(request.workbookReferences, undefined);
  const [submission] = request.submissions.map(input => StandaloneOcrInput.parse(input));
  assert.ok(submission);
  assert.notEqual(submission.readingId, SOURCE_PDF.readingId);
  assert.deepEqual({ ...submission, readingId: SOURCE_PDF.readingId }, SOURCE_PDF);
  assert.equal(upload.mock.calls.length, 0);
});

function submitFocusedRetry(retry: HTMLButtonElement) {
  return act(async () => {
    assert.equal(retry.type, "submit");
    assert.ok(retry.form);
    retry.focus();
    assert.equal(document.activeElement, retry);
    retry.form.requestSubmit(retry);
  });
}

it("submits the served Standalone OCR Retry from its keyboard form and keeps explicit Rerun in review", async () => {
  const fixture = selectiveOcrRetryFixture("current");
  const { source, sent, reruns, plans, warnings, upload, runDetail } = await mountOcrSurface("Logs", "saved", false, fixture);
  const retry = await vi.waitFor(() => button(document.body, "Retry step"));
  assert.equal(retry.disabled, false);
  assert.deepEqual([sent.mock.calls, reruns.mock.calls, plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], [], [], []]);
  runDetail.mockClear();
  await submitFocusedRetry(retry);
  await vi.waitFor(() => assert.match(document.body.textContent ?? "", /Decision confirmed/u));
  assert.equal(sent.mock.calls.length, 1);
  const { commandId, requestedAt, ...command } = CommandRequestSchema.parse(sent.mock.calls[0]?.[0]);
  assert.ok(commandId && requestedAt);
  assert.deepEqual(command, { family: "run", type: "retry", source: "run-detail", requestedBy: fixture.profile.bootstrap.actor.id, target: source });
  assert.deepEqual(runDetail.mock.calls.slice(0, 2).map(([id]) => id), [source.runId, fixture.replacementId]);
  assert.equal(retry.disabled, true);
  await click(retry);
  assert.equal(sent.mock.calls.length, 1);
  assert.equal(document.querySelector(".launch-dialog"), null);
  assert.deepEqual([reruns.mock.calls, plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], [], []]);
  await openRerun("Logs", source.runId);
  await vi.waitFor(() => assert.match(currentDialog().textContent ?? "", /Saved roster/u));
  assert.deepEqual(reruns.mock.calls, [[source]]);
  assert.deepEqual([plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], []]);
  assert.equal(sent.mock.calls.length, 1);
});

it.each(["wrong retryOf", "same attempt", "parented", "lost"] as const)("holds uncertain Standalone OCR Retry without replay (%s)", async evidence => {
  const { sent, reruns, plans, warnings, upload } = await mountOcrSurface("Logs", "saved", false, selectiveOcrRetryFixture(evidence));
  const retry = await vi.waitFor(() => button(document.body, "Retry step"));
  await submitFocusedRetry(retry);
  await vi.waitFor(() => {
    assert.match(document.body.textContent ?? "", evidence === "lost" ? /Not confirmed yet/u : /The result could not be confirmed/u);
    assert.equal(button(document.body, "Retry step").disabled, true);
  });
  assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Replay exact decision"), false);
  assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/u);
  assert.equal(sent.mock.calls.length, 1);
  assert.deepEqual([reruns.mock.calls, plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], [], []]);
});

it("checks the lost Standalone OCR Retry from served Logs without another POST", async () => {
  const fixture = selectiveOcrRetryFixture("lost");
  const retryResult = vi.fn<(url: string, init: RequestInit | undefined) => Response>()
    .mockReturnValueOnce(Response.json({ state: "unavailable" }));
  const { source, sent, retryPosts, reruns, plans, warnings, upload, runDetail } =
    await mountOcrSurface("Logs", "saved", false, { ...fixture, retryResult });
  const retry = await vi.waitFor(() => button(document.body, "Retry step"));
  await submitFocusedRetry(retry);
  const firstCheck = await vi.waitFor(() => button(document.body, "Check outcome"));
  const [request] = retryPosts.map(input => CommandRequestSchema.parse(input));
  assert.ok(request);
  assert.deepEqual(request.target, source);
  assert.equal(request.requestedBy, fixture.profile.bootstrap.actor.id);
  assert.equal(firstCheck.type, "button");
  assert.equal(retryResult.mock.calls.length, 0);
  runDetail.mockClear();
  await act(async () => { firstCheck.click(); firstCheck.click(); });
  assert.equal(document.body.textContent?.includes("Not confirmed yet"), true);
  assert.equal(retryResult.mock.calls.length, 1);
  assert.deepEqual(runDetail.mock.calls.slice(), []);
  assert.equal(button(document.body, "Retry step").disabled, true);

  retryResult.mockReturnValueOnce(Response.json({
    state: "recorded", commandId: request.commandId, target: source, successorRunId: fixture.replacementId,
  }));
  await click(button(document.body, "Check outcome"));
  await vi.waitFor(() => assert.match(document.body.textContent ?? "", /Decision confirmed/u));
  assert.equal(retryResult.mock.calls.length, 2);
  for (const [url, init] of retryResult.mock.calls) {
    assert.equal(url, `http://fixture.test/api/v1/run-commands/${request.commandId}/retry-result?runId=${source.runId}&expectedVersion=${source.expectedVersion}`);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.body, undefined);
  }
  assert.deepEqual(runDetail.mock.calls.slice(0, 2).map(([id]) => id), [source.runId, fixture.replacementId]);
  const held = button(document.body, "Retry step");
  assert.equal(held.disabled, true);
  await click(held);
  assert.equal(retryPosts.length, 1);
  assert.equal(sent.mock.calls.length, 1);
  assert.deepEqual([reruns.mock.calls, plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], [], []]);
});

async function queueRetry(runId: string) {
  const navigation = await vi.waitFor(() => button(document.querySelector('nav[aria-label="Workflows"]') ?? document.body, descriptor.label));
  await click(navigation);
  return vi.waitFor(() => {
    const row = document.querySelector(`[aria-label="Queue"] [data-demo-row-id="${runId}"]`);
    assert.ok(row);
    return row;
  });
}

function visitRetryDay(day: string, runId?: string) {
  return act(async () => {
    window.history.pushState({ hrDashboardRouteCursor: 1 }, "", `/?day=${day}${runId === undefined ? "" : `&run=${runId}&section=logs`}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

it.each(["current", "wrong retryOf", "same attempt", "parented", "absent"] as const)("dispatches only a projected cancelled OCR Retry and requires successor proof (%s)", async evidence => {
  const fixture = selectiveOcrRetryFixture(evidence, "cancelled");
  const { sent, retryPosts, runDetail, reruns, plans } = await mountOcrSurface("Queue", "saved", false, fixture);
  const row = await queueRetry(fixture.source.runId);
  assert.ok(button(row, "Rerun"));
  const retry = [...row.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.getAttribute("aria-label") === "Retry" || candidate.textContent?.trim() === "Retry");
  if (evidence === "absent") {
    assert.equal(retry, undefined);
    assert.equal(sent.mock.calls.length, 0);
    return;
  }
  assert.ok(retry);
  runDetail.mockClear();
  await click(retry);
  await vi.waitFor(() => assert.equal(runDetail.mock.calls.filter(([id]) => id === fixture.replacementId).length, 1));
  assert.equal(retryPosts.length, 1);
  const request = CommandRequestSchema.parse(retryPosts[0]);
  assert.equal(request.source, "queue");
  assert.deepEqual(request.target, fixture.source);
  assert.equal(request.type, "retry");
  await visitRetryDay(fixture.profile.day.day, fixture.source.runId);
  await vi.waitFor(() => assert.match(document.body.textContent ?? "", evidence === "current" ? /Decision confirmed/u : /The result could not be confirmed/u));
  assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Replay exact decision"), false);
  assert.deepEqual([reruns.mock.calls, plans.mock.calls], [[], []]);
  assert.equal(sent.mock.calls.length, 1);
});

it.each(["failed", "cancelled"] as const)("checks a lost %s OCR Retry after returning to the original day", async outcome => {
  const fixture = selectiveOcrRetryFixture("lost", outcome);
  const retryResult = vi.fn<(url: string, init: RequestInit | undefined) => Response>();
  const { source, retryPosts, sent, runDetail } = await mountOcrSurface(outcome === "failed" ? "Logs" : "Queue", "saved", false, { ...fixture, retryResult });
  if (outcome === "failed") await submitFocusedRetry(await vi.waitFor(() => button(document.body, "Retry step")));
  else {
    await click(button(await queueRetry(source.runId), "Retry"));
    await visitRetryDay(fixture.profile.day.day, source.runId);
  }
  await vi.waitFor(() => button(document.body, "Check outcome"));
  const request = CommandRequestSchema.parse(retryPosts[0]);
  await visitRetryDay("2026-01-01");
  await vi.waitFor(() => assert.equal(document.querySelector(`[data-demo-row-id="${source.runId}"]`), null));
  assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Check outcome"), false);
  await visitRetryDay(fixture.profile.day.day, source.runId);
  const check = await vi.waitFor(() => button(document.body, "Check outcome"));
  assert.equal(retryResult.mock.calls.length, 0);
  retryResult.mockReturnValueOnce(Response.json({ state: "recorded", commandId: request.commandId, target: source, successorRunId: fixture.replacementId }));
  runDetail.mockClear();
  await click(check);
  await vi.waitFor(() => assert.match(document.body.textContent ?? "", /Decision confirmed/u));
  assert.equal(retryResult.mock.calls.length, 1);
  assert.equal(retryResult.mock.calls[0]?.[0], `http://fixture.test/api/v1/run-commands/${request.commandId}/retry-result?runId=${source.runId}&expectedVersion=${source.expectedVersion}`);
  assert.deepEqual(runDetail.mock.calls.slice(0, 2).map(([id]) => id), [source.runId, fixture.replacementId]);
  if (outcome === "cancelled") {
    await visitRetryDay(fixture.profile.day.day);
    await click(button(await queueRetry(source.runId), "Retry"));
  } else {
    const retry = button(document.body, "Retry step");
    assert.equal(retry.disabled, true);
    await click(retry);
  }
  assert.equal(retryPosts.length, 1);
  assert.equal(sent.mock.calls.length, 1);
});

it.each(["stale", "absent"] as const)("keeps Standalone OCR Retry unavailable with %s served authority", async evidence => {
  const { sent, reruns, plans, warnings, upload } = await mountOcrSurface("Logs", "saved", false, selectiveOcrRetryFixture(evidence));
  await vi.waitFor(() => assert.match(document.body.textContent ?? "", /PDF read failed/u));
  const retry = [...document.querySelectorAll("button")].find(candidate => candidate.textContent === "Retry step");
  if (evidence === "stale") {
    assert.ok(retry?.disabled);
    await click(retry);
  } else assert.equal(retry, undefined);
  assert.deepEqual([sent.mock.calls, reruns.mock.calls, plans.mock.calls, warnings.mock.calls, upload.mock.calls], [[], [], [], [], []]);
});

function pressDialogEnter() {
  return act(async () => currentDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}

it.each([["Queue", false], ["Logs", true]] as const)("%s verifies the active roster before review with read-only = %s", async (entry, readOnly) => {
  const { source, reruns, warnings, plans, sent, upload } = await mountOcr(entry, "saved", readOnly, "exact");
  await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.equal(button(dialog, "Next").disabled, false);
    assert.ok(dialog.textContent?.includes("Roster.xlsx"));
    assert.equal(dialog.textContent?.includes(ROSTER_REFUSAL), false);
  });
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
  await pressDialogEnter();
  const start = await vi.waitFor(() => {
    const start = button(currentDialog(), "Start run");
    assert.equal(start.disabled, readOnly);
    return start;
  });
  assert.deepEqual(reruns.mock.calls, [[source]]);
  assert.ok(currentDialog().textContent?.includes("Roster.xlsx"));
  assert.equal(currentDialog().querySelector('[data-run-choice="Form"]')?.textContent, "Oath");
  await pressDialogEnter();
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
  if (readOnly) {
    assert.ok(currentDialog().textContent?.includes(SAMPLE_REASON));
    return;
  }
  await click(start);
  await vi.waitFor(() => assert.equal(sent.mock.calls.length, 1));
  assert.equal(plans.mock.calls.length, 1);
  const request = StartPlanRequestSchema.parse(plans.mock.calls[0]?.[0]);
  assert.equal(request.rerunSource?.runId, source.runId);
  assert.equal(request.rerunSource?.expectedVersion, source.expectedVersion);
  assert.equal(request.rerunSource?.intent, "rerun");
  assert.equal(CommandRequestSchema.parse(sent.mock.calls[0]?.[0]).type, "start-run");
  assert.deepEqual(request.workbookReferences, ORIGINAL_ROSTER_REFERENCES.map(({ version, ...pick }) => ({ ...pick, entry: 1, expectedVersion: version })));
  const submission = StandaloneOcrInput.parse(request.submissions[0]);
  assert.notEqual(submission.readingId, SOURCE_PDF.readingId);
  assert.deepEqual({ ...submission, readingId: SOURCE_PDF.readingId }, { ...SOURCE_PDF, rosterMode: "saved" });
  assert.equal(upload.mock.calls.length, 0);
});

it.each(["stale", "missing-workbook"] as const)("blocks a saved-roster Rerun with %s source evidence", async evidence => {
  const { warnings, plans, sent } = await mountOcr("Queue", "saved", false, evidence);
  await click(await vi.waitFor(() => {
    assert.ok(currentDialog().textContent?.includes(ROSTER_REFUSAL));
    return button(currentDialog(), "Next");
  }));
  assert.equal(button(currentDialog(), "Start run").disabled, true);
  assert.ok(currentDialog().textContent?.includes("Saved roster"));
  await pressDialogEnter();
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls], [[], [], []]);
});

it.each(["missing-pdf", "missing-mode"] as const)("refuses completed OCR Rerun with %s", async evidence => {
  const { warnings, plans, sent, upload } = await mountOcr("Queue", "none", false, evidence);
  await vi.waitFor(() => assert.ok(currentDialog().querySelector('[role="alert"]')));
  assert.equal(button(currentDialog(), "Next").disabled, true);
  assert.equal(currentDialog().textContent?.includes("No roster"), false);
  await pressDialogEnter();
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
});

it("captures the active roster for ordinary failed OCR Rerun after explicit Start", async () => {
  const { source, reruns, warnings, plans, sent, upload } = await mountOcrFixture("Queue", "saved", false, failedOcrFixture());
  await click(await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.ok(dialog.textContent?.includes("Roster.xlsx"));
    const next = button(dialog, "Next");
    assert.equal(next.disabled, false);
    return next;
  }));
  const start = await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.ok(dialog.textContent?.includes("Saved roster"));
    const start = button(dialog, "Start run");
    assert.equal(start.disabled, false);
    return start;
  });
  await pressDialogEnter();
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
  await click(start);
  await vi.waitFor(() => assert.equal(sent.mock.calls.length, 1));
  assert.deepEqual(reruns.mock.calls, [[source]]);
  assert.equal(plans.mock.calls.length, 1);
  const request = StartPlanRequestSchema.parse(plans.mock.calls[0]?.[0]);
  assert.equal(request.rerunSource?.intent, "rerun");
  assert.equal(request.rerunSource?.runId, source.runId);
  assert.equal(request.rerunSource?.expectedVersion, source.expectedVersion);
  assert.deepEqual(request.workbookReferences, ORIGINAL_ROSTER_REFERENCES.map(({ libraryId, sheetId, version }) => ({
    entry: 1, libraryId, sheetId, expectedVersion: version,
  })));
  const submission = StandaloneOcrInput.parse(request.submissions[0]);
  assert.notEqual(submission.readingId, SOURCE_PDF.readingId);
  assert.deepEqual({ ...submission, readingId: SOURCE_PDF.readingId }, { ...SOURCE_PDF, rosterMode: "saved" });
  assert.equal(CommandRequestSchema.parse(sent.mock.calls[0]?.[0]).type, "start-run");
  assert.equal(upload.mock.calls.length, 0);
});

it("blocks ordinary failed OCR Rerun when the saved selection is missing", async () => {
  const { source, reruns, warnings, plans, sent, upload } = await mountOcrFixture("Queue", "saved", false, failedOcrFixture("missing-workbook"));
  await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.ok(dialog.textContent?.includes("Saved roster"));
    assert.equal(button(dialog, "Next").disabled, true);
  });
  await pressDialogEnter();
  assert.deepEqual(reruns.mock.calls, [[source]]);
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
});

const refusedSources = [
  ["Queue", "source-invalid"], ["Logs", "source-invalid"], ["Queue", "source-stale"], ["Logs", "source-stale"],
] as const;
const sourceGuidance = {
  "source-invalid": /Use Start run because the earlier run’s source could not be verified/u,
  "source-stale": /Reopen Rerun from the current Queue row because the earlier run changed/u,
} satisfies Record<SourceRefusal, RegExp>;

it.each(refusedSources)("%s gives a safe next step for served %s without offering to reload", async (entry, refusal) => {
  const fixture = { ...completedOcrFixture("saved", "exact"), refusal };
  const { source, reruns, warnings, plans, sent, upload } = await mountOcrFixture(entry, "saved", false, fixture);
  await vi.waitFor(() => {
    const dialog = currentDialog();
    assert.match(dialog.querySelector('[role="alert"]')?.textContent ?? "", sourceGuidance[refusal]);
    assert.equal(button(dialog, "Next").disabled, true);
    assert.equal([...dialog.querySelectorAll("button")].some(candidate => candidate.textContent?.trim() === "Retry"), false);
  });
  await pressDialogEnter();
  assert.deepEqual(reruns.mock.calls, [[source]]);
  assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
});

it.each(["Queue", "Logs"] as const)("%s can retry a stalled Rerun source read and ignore its late response", async entry => {
  const stalled = Promise.withResolvers<Response>();
  const resumed = Promise.withResolvers<Response>();
  const sourceRead = vi.fn<NonNullable<OcrFixture["sourceRead"]>>()
    .mockReturnValueOnce(stalled.promise).mockReturnValueOnce(resumed.promise);
  const fixture = completedOcrFixture("none");
  const { source, reruns, warnings, plans, sent, upload } = await mountOcrSurface(entry, "none", false, { ...fixture, sourceRead });
  await act(async () => vi.dynamicImportSettled());
  const url = `http://fixture.test/api/v1/runs/${source.runId}/rerun-values?expectedVersion=${source.expectedVersion}`;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await openRerun(entry, source.runId);
    await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS - 1); });
    assert.deepEqual(reruns.mock.calls, [[source]]);
    assert.deepEqual(sourceRead.mock.calls.map(([path]) => path), [url]);
    assert.equal(sourceRead.mock.calls[0]?.[1]?.aborted, false);
    assert.equal(document.querySelector(".launch-dialog"), null);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const dialog = currentDialog();
    assert.doesNotMatch(dialog.textContent ?? "", /Loading source/u);
    const alert = dialog.querySelector('[role="alert"]');
    assert.match(alert?.textContent ?? "", /Couldn't read the earlier run\./u);
    assert.equal(button(dialog, "Next").disabled, true);
    assert.equal(sourceRead.mock.calls.length, 1);
    assert.equal(sourceRead.mock.calls[0]?.[1]?.aborted, true);
    assert.ok(alert);
    const retry = button(alert, "Retry");
    assert.equal(retry.disabled, false);

    await click(retry);
    assert.deepEqual(reruns.mock.calls, [[source], [source]]);
    assert.deepEqual(sourceRead.mock.calls.map(([path]) => path), [url, url]);
    assert.equal(sourceRead.mock.calls[1]?.[1]?.aborted, false);
    assert.equal(currentDialog(), dialog);
    assert.match(dialog.textContent ?? "", /Loading source/u);
    assert.equal(button(dialog, "Next").disabled, true);

    await act(async () => resumed.resolve(Response.json({ state: "available", snapshot: fixture.snapshot })));
    assert.match(dialog.textContent ?? "", /No roster/u);
    assert.equal(button(dialog, "Next").disabled, false);

    const late = completedOcrFixture("saved", "exact").snapshot;
    await act(async () => stalled.resolve(Response.json({ state: "available", snapshot: late })));
    assert.equal(currentDialog(), dialog);
    assert.deepEqual(reruns.mock.calls, [[source], [source]]);
    assert.equal(sourceRead.mock.calls.length, 2);
    assert.match(dialog.textContent ?? "", /No roster/u);
    assert.doesNotMatch(dialog.textContent ?? "", /Roster\.xlsx|Couldn't read the earlier run/u);
    assert.equal(button(dialog, "Next").disabled, false);
    assert.deepEqual([warnings.mock.calls, plans.mock.calls, sent.mock.calls, upload.mock.calls], [[], [], [], []]);
  } finally {
    vi.useRealTimers();
  }
});
