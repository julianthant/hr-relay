// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import type { z } from "zod";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { useRunLaunch } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { readLaunchRecovery, retainLaunchFinal } from "../../../../src/dashboard/surfaces/run-start/run-launch-recovery.js";
import { RunLaunchHost } from "../../../../src/dashboard/surfaces/run-start/run-launch.js";
import { ItemAttemptHistoryResponseSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { StartCommandResultWireSchema, startCommandFingerprint } from "../../../../src/models/dashboard/start-command-result.js";
import { StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { FIXTURE_RUN_DETAILS } from "../../../support/fixtures/dashboard/fixture-detail.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../../support/fixtures/dashboard/fixture-queue.js";
import { uuidOf } from "../../../support/fixtures/dashboard/fixture-identity.js";
import { RUN_DIALOG_ONBOARDING_CATALOG, RUN_DIALOG_RERUN_CATALOG, RUN_DIALOG_RERUN_SOURCE,
  runDialogRerunSnapshot } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
const MAIN_REGION_ID = "test-main";
const scenarios = ["successor chain", "unrelated run", "missing root", "substituted root", "substituted receipt root", "wrong root mode",
  "wrong receipt count", "missing supersession", "wrong supersession revision", "recovery from Rerun"] as const;
type Scenario = typeof scenarios[number] | "Queue rename after supersession";
let mounted: Root | undefined;

afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined;
  await h.cleanup();
});

function recoveryFixture(scenario: Scenario) {
  const base = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.failedRun);
  assert.ok(base?.parent === null);
  const planned = StartPlanWireSchema.parse({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), workflowId: "onboarding" });
  const superseded = QueueSurfaceWireSchema.parse({ ...base, workflowId: planned.workflowId,
    runId: uuidOf(700), attempt: 1, status: "cancelled", rowRevision: 3, actions: [] });
  const plan = StartPlanWireSchema.parse({ ...planned, planned: planned.planned.map(entry => ({ ...entry, supersedeTargets: [
    { runId: superseded.runId, traceId: superseded.traceId, version: 2, attempt: 1, claimGeneration: 0 },
  ] })) });
  const command = StartCommandRequestSchema.parse({ commandId: h.APPLIED.commandId, requestedBy: plan.plannedBy,
    requestedAt: "2026-08-26T21:00:00.000Z", source: "run-start", family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  const original = QueueSurfaceWireSchema.parse({ ...base, runId: uuidOf(701), workflowId: plan.workflowId, attempt: 2,
    actorId: plan.plannedBy, configFingerprint: plan.fingerprints.configFingerprint, descriptorHash: plan.fingerprints.descriptorFingerprint,
    dryRun: false, actions: [], session: { state: "present", sessionId: uuidOf(702), itemScope: "session",
      origin: { kind: "start-plan", startPlanId: plan.startPlanId, actorId: plan.plannedBy } } });
  const retry = QueueSurfaceWireSchema.parse({ ...original, runId: uuidOf(703), attempt: 3 });
  const later = QueueSurfaceWireSchema.parse({ ...retry, runId: uuidOf(704), attempt: 4 });
  const priorRow: QueueSurfaceWire = scenario === "Queue rename after supersession" ? QueueSurfaceWireSchema.parse({ ...superseded, rowRevision: superseded.rowRevision + 1,
    displayName: { state: "present", value: "Renamed after supersession" } }) : superseded;
  const candidateRows = scenario === "recovery from Rerun" ? [original, priorRow] : [later, retry, original, priorRow];
  const rows = candidateRows.flatMap<z.input<typeof QueueSurfaceWireSchema>>(row => {
    if ((scenario === "missing root" && row === original) || (scenario === "missing supersession" && row === superseded)) return [];
    if (scenario === "substituted root" && row === original) return [{ ...row, itemId: uuidOf(705) }];
    if (scenario === "wrong root mode" && row === original) return [{ ...row, dryRun: true }];
    if (scenario === "wrong supersession revision" && row === superseded) return [{ ...row, rowRevision: 4 }];
    return [row];
  });
  const reply = StartCommandResultWireSchema.parse({ state: "recorded", dryRun: false, commandFingerprint: startCommandFingerprint(command),
    result: { state: "applied", commandId: command.commandId, affectedTargets: [{ family: "start", ...command.target },
      ...[scenario === "substituted receipt root" ? retry : original, superseded, ...(scenario === "wrong receipt count" ? [retry] : [])]
        .map(row => ({ family: "run", runId: row.runId }))] } });
  return { plan, command, original, superseded, retry, later, reply,
    day: DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: rows, attemptHistory: rows.map(({ runId, startedAt, endedAt }) => ({ runId, startedAt, endedAt })) }) };
}

function attemptHistory(row: QueueSurfaceWire) {
  const { runId, workflowId, itemId, attempt, rowRevision } = row;
  const identity = { runId, workflowId, itemId, attempt, rowRevision, disposition: "live" };
  return ItemAttemptHistoryResponseSchema.parse({ schemaVersion: 1, state: "available", selected: { ...identity, state: "present" },
    item: { workflowId, itemId }, page: { limit: 50, offset: 0, totalEntries: 1, nextCursor: null,
      entries: [{ ...identity, partitionDay: FIXTURE_DAY_WIRE.day }] } });
}

async function checkOriginalReceipt(scenario: Scenario) {
  const f = recoveryFixture(scenario);
  retainLaunchFinal(window.sessionStorage, f.command, f.plan, {});
  const applied = vi.fn();
  const executeCommand = vi.fn(async () => h.APPLIED);
  const startCommandResult = vi.fn(async () => f.reply);
  const itemAttemptHistory = vi.fn(async (runId: string) => {
    const row = [f.original, f.superseded, f.retry].find(candidate => candidate.runId === runId);
    assert.ok(row);
    const historyRow = scenario === "Queue rename after supersession" && row === f.superseded ? QueueSurfaceWireSchema.parse({ ...row, rowRevision: row.rowRevision + 1 }) : row;
    return attemptHistory(historyRow);
  });
  const runDetail = vi.fn(async (runId: string) => {
    const detail = FIXTURE_RUN_DETAILS[FIXTURE_IDS.failedRun];
    const row = [f.original, f.retry, f.later].find(candidate => candidate.runId === runId);
    assert.ok(detail && row);
    const retryOf = row === f.original ? undefined : row === f.later ? f.retry.runId
      : scenario === "unrelated run" ? uuidOf(706) : f.original.runId;
    return RunDetailWireSchema.parse({ ...detail, runId, rowRevision: row.rowRevision, header: { ...detail.header,
      runId, workflowId: row.workflowId, traceId: row.traceId, attempt: row.attempt, retryOf } });
  });
  const client = h.stubClient({ executeCommand, startCommandResult, itemAttemptHistory, runDetail,
    dashboardDay: async () => f.day, rerunValues: async () => runDialogRerunSnapshot(),
    workbookList: async () => [], workbookCatalog: async () => [], workbookTypes: async () => [],
    workbookCompatibility: async () => ({ workflows: [], libraries: [] }) });
  const catalog = [...RUN_DIALOG_ONBOARDING_CATALOG, ...RUN_DIALOG_RERUN_CATALOG];
  const rerun = scenario === "recovery from Rerun" ? RUN_DIALOG_RERUN_SOURCE : undefined;
  function Launch() {
    return createElement(RunLaunchHost, { controller: useRunLaunch(true, MAIN_REGION_ID), catalog,
      panelWorkflowId: f.plan.workflowId, actorId: h.ACTOR_ID, onApplied: applied });
  }
  function Route() {
    const [route, setRoute] = useState<AppRouteState>({ start: true, view: rerun === undefined ? {} : { launchRerun: rerun } });
    return createElement(ViewNavigationProvider, { route, setRoute, children: createElement(Launch) });
  }
  const host = document.createElement("main");
  host.id = MAIN_REGION_ID;
  host.tabIndex = -1;
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(ToastProvider, { children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID, children: createElement(Route) }) }) })));
  await h.settle();
  if (rerun !== undefined) assert.ok(document.querySelector(".launch-rerun"));
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
  const check = h.buttons().find(button => h.buttonName(button) === "Check result");
  assert.ok(check);
  await act(async () => check.click());
  await h.settle();
  assert.equal(startCommandResult.mock.calls.length, 1);
  assert.deepEqual(executeCommand.mock.calls, []);
  if (scenario === "successor chain" || scenario === "Queue rename after supersession" || scenario === "recovery from Rerun") {
    assert.deepEqual(itemAttemptHistory.mock.calls.map(([id]) => id), [f.original.runId, f.superseded.runId]);
    assert.deepEqual(runDetail.mock.calls.map(([id]) => id), rerun === undefined ? [f.later.runId, f.retry.runId] : []);
    assert.deepEqual(applied.mock.calls, [[f.plan.workflowId, 1, f.original.runId, f.day.day]]);
    assert.equal(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), null);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, "Run submission confirmed");
  } else {
    const checkedSuccessors = scenario === "unrelated run" ? [f.later.runId, f.retry.runId]
      : scenario === "substituted receipt root" ? [f.later.runId, f.original.runId] : [];
    assert.deepEqual(runDetail.mock.calls.map(([id]) => id), checkedSuccessors);
    assert.deepEqual(applied.mock.calls, []);
    assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), f.command);
    assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Rehire start could not be confirmed and stays locked/u);
    assert.equal(document.querySelector('[data-slot="toast-title"]'), null);
    const close = h.buttons().find(button => button.closest('[role="dialog"]') !== null && h.buttonName(button) === "Close");
    assert.ok(close, "the locked result dialog has a Close button");
    await act(async () => close.click());
  }
  await vi.waitFor(() => {
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.ok(document.activeElement === host, "dialog close restores focus to the mounted main region");
  });
}

it.each(scenarios)("checks the original Start receipt with %s", checkOriginalReceipt);

it("confirms the original Start receipt after a Queue rename of the superseded run",
  () => checkOriginalReceipt("Queue rename after supersession"));
