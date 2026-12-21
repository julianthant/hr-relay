// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../src/models/dashboard/start-plan.js";
import { StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { completedOcrFixture, descriptor, ORIGINAL_ROSTER_REFERENCES, PLANNED_ROSTER_REFERENCES, ROSTER_READS, SOURCE_PDF } from "../../support/fixtures/dashboard/standalone-ocr-roster.js";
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
function fixtureClient(entry: Entry, mode: Mode, sample: boolean, { profile, row, source, snapshot }: ReturnType<typeof completedOcrFixture>) {
  const { app } = createFixtureBff({ profile });
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/v1/start-plans" && init?.method === "POST") {
      return Response.json(planFor(await new Request(url, init).json(), mode));
    }
    if (pathname !== `/api/v1/runs/${source.runId}/rerun-values`) return app.request(url, init);
    return searchParams.get("expectedVersion") === String(source.expectedVersion)
      ? Response.json({ state: "available", snapshot }) : Response.json({ state: "refused", code: "source-stale" }, { status: 409 });
  } });
  const reruns = vi.fn((input: unknown) => transport.rerunValues(input));
  const plans = vi.fn((input: unknown) => transport.submitStartPlan(input));
  const upload = vi.fn<DashboardClient["uploadOcrSource"]>(async () => { throw new Error("Rerun attempted a new upload"); });
  const sent = vi.fn<DashboardClient["executeCommand"]>(async input => CommandResultSchema.parse({
    state: "rejected", code: "invalid-state", message: "Synthetic command refusal", commandId: CommandRequestSchema.parse(input).commandId,
  }));
  const warnings = vi.fn<DashboardClient["previewRerunWarnings"]>(async input => RerunWarningWireSchema.parse({
    workflowId: row.workflowId, rerun: { source: RerunWarningRequestSchema.parse(input).source, warnings: [], warningDigest: fixtures.HASH },
  }));
  const client: DashboardClient = { ...transport, ...(mode === "saved" ? ROSTER_READS : {}),
    ...(sample ? { environment: async () => ({ kind: "installed", profile: "development", scenario: "everyday" }) } : {}),
    readPreflight: async () => sample ? { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON } : fixtures.READY,
    checkChatGptAccount: async () => FIXTURE_CHATGPT_OCR_AVAILABLE,
    runDetail: async () => detail({ row, workflowLabel: descriptor.label }),
    subscribeDay(input) {
      assert.equal(input.day, profile.day.day);
      input.onDay(profile.day); input.onState({ state: "live" });
      return entry === "Logs" ? streamingRunPanel(input, client) : { select() {}, close() {} };
    },
    rerunValues: reruns, submitStartPlan: plans, executeCommand: sent, previewRerunWarnings: warnings, uploadOcrSource: upload,
  };
  return { client, reruns, plans, sent, warnings, upload };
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
      assert.ok(found, `Missing completed ${descriptor.label} row for ${runId}`);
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

async function mountOcr(entry: Entry, mode: Mode, sample: boolean, evidence?: Parameters<typeof completedOcrFixture>[1]) {
  const fixture = completedOcrFixture(mode, evidence);
  const world = fixtureClient(entry, mode, sample, fixture);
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
  await openRerun(entry, runId);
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
