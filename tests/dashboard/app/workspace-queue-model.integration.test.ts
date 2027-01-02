// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { act, createElement, useLayoutEffect } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { composeCommandRequest } from "../../../src/dashboard/app/commands/command-dispatch.js";
import { runDetailMatches } from "../../../src/dashboard/app/navigation/run-navigation.js";
import { WORKFLOW_SOURCES } from "../../../src/dashboard/app/workflow-sources.js";
import { useDashboardCommandBinding } from "../../../src/dashboard/state/client-context-model.js";
import type { DashboardDayState } from "../../../src/dashboard/state/use-dashboard-day.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import {
  DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type RunPanel, type StreamRow,
} from "../../../src/models/dashboard/subscription.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { servedLogsComposition } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

function failedCard(label: string, person: string) {
  const cards = document.querySelectorAll('[data-queue-scroll] .queue-row[role="group"]');
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.ok(card.textContent?.includes(person));
  assert.ok(card.textContent?.includes(`${label} · No run was created`));
  assert.ok(card.querySelector('[data-queue-mark="failed"]'));
  assert.ok(card.querySelector('button, a, [tabindex], [data-queue-open]') === null);
  assert.equal(document.querySelector('[data-queue-band="failed"] span')?.textContent, "1");
}

async function openStatuses() {
  const trigger = document.querySelector('header[aria-label="Queue header"] button[aria-label^="Options"]');
  assert.ok(trigger);
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  const status = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Status"));
  assert.ok(status);
  await act(async () => {
    status.focus();
    status.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  });
}

function option(name: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(node => node.querySelector(".flex-1")?.textContent === name);
  assert.ok(item, name);
  assert.equal(item.querySelector(".queue-options-count")?.textContent, "1");
  return item;
}

it.each([true, false])("keeps a failed Start visible for an unavailable workflow with a retained done run: %s", async retained => {
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    disconnect() {}
  });
  const workflowId = "retired-workflow";
  const done = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(done?.status === "done");
  const statusCounts = [{ status: "failed", count: 1 }, ...(retained ? [{ status: "done", count: 1 }] : [])];
  const { app } = createFixtureBff();
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) }) };
  client.subscribeDay = input => {
    input.onDay(DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, day: input.day,
      queueSurfaces: retained ? [{ ...done, workflowId }] : [],
      workflowCounts: [{ workflowId, count: statusCounts.length, statusCounts },
        { workflowId: "i9-lookup", count: 1, statusCounts: [{ status: "failed", count: 1 }] }],
      statusCounts: statusCounts.map(entry => entry.status === "failed" ? { ...entry, count: 2 } : entry),
      failedStarts: [
        { commandId: FIXTURE_IDS.failedRun, workflowId, status: "failed", people: ["Sky Example"] },
        { commandId: FIXTURE_IDS.queuedRun, workflowId: "i9-lookup", status: "failed", people: ["Hidden Example"] },
      ] }));
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  };
  const view = JSON.stringify({ queueFilter: ["failed"] });
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}&view=${encodeURIComponent(view)}`);
  try {
    await screen.mountSurface(client, createElement(DashboardApp, { workflowComposition: servedLogsComposition }));
    failedCard("Unavailable workflow", "Sky Example");
    await openStatuses();
    assert.equal(option("Failed").getAttribute("aria-checked"), "true");
    option("Needs you or failed");
  } finally {
    await screen.dispose();
  }
});

it("receives a refused Start in the open Queue and keeps Failed and Needs you counts with its workflow", async () => {
  const relay = await world.open("fail-run-insert");
  await relay.show();
  const workflows = () => document.querySelector('nav[aria-label="Workflows"]');
  await relay.press(workflows, /^Person Lookup/u);
  const queue = () => document.querySelector('[data-queue-scroll]');
  await relay.waitFor(() => queue()?.textContent?.includes("No runs on this day") || undefined, "the empty subscribed Queue");
  await assert.rejects(relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID }), /commands refused/u);
  await relay.waitFor(() => queue()?.querySelector('[data-queue-mark="failed"]'), "the streamed failure");
  failedCard("Person Lookup", EXECUTOR_EID);
  await relay.press(workflows, /^Separations/u);
  assert.equal(document.querySelector(".queue-header-title")?.textContent, "Separations");
  assert.equal(queue()?.querySelectorAll("[data-queue-body]").length, 0);
  await relay.press(workflows, /^Person Lookup/u);
  await openStatuses();
  for (const name of ["Failed", "Needs you or failed"]) {
    await act(async () => { option(name).click(); });
    assert.equal(option(name).getAttribute("aria-checked"), "true");
    failedCard("Person Lookup", EXECUTOR_EID);
    await act(async () => { option("All").click(); });
  }
  assert.deepEqual(relay.stored.startOutcomes(), [{ workflow: "person-lookup", state: "rejected", code: "RUN_START_FAILED" }]);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

function historicalQueueRow(runId: string, latest: "running" | "done") {
  const row = document.querySelector(`[data-demo-row-id="${runId}"][data-selected]`);
  const badge = latest === "done" ? "verifiedDone" : "running";
  if (!row?.querySelector(`[data-queue-mark="${badge}"]`)) return undefined;
  const line = row.querySelector("[data-queue-line]")?.textContent;
  const title = row.querySelector("[data-demo-row-title]")?.textContent;
  const label = `${title} · Latest #2 ${latest} · Viewing #1 (interrupted)`;
  const open = row.querySelector<HTMLButtonElement>("[data-queue-open]");
  assert.ok(open);
  assert.equal(row.getAttribute("aria-label"), label);
  assert.equal(open.getAttribute("aria-label"), label);
  assert.equal(open.getAttribute("aria-pressed"), "true");
  assert.ok(line, "The selected Queue row must show its status line");
  assert.ok(line.startsWith(`Latest #2 ${latest} · Viewing #1 (interrupted) · `), line);
  assert.ok(line.includes("The worker could not start"), line);
  assert.match(row.querySelector("[data-queue-time]")?.getAttribute("data-hover-label") ?? "", /^Added [0-9]/u);
  assert.equal(row.parentElement?.previousElementSibling?.getAttribute("data-queue-band"), latest === "done" ? "finished" : "active");
  assert.equal(document.querySelectorAll("[data-demo-row-id]").length, 1);
  assert.equal(new URLSearchParams(location.search).get("run"), runId);
  return { row, open };
}

it("offers Retry in Queue and Logs when a worker never starts and keeps the first run interrupted", async () => {
  const relay = await world.open();
  await relay.show();
  await relay.press(() => document.querySelector('nav[aria-label="Workflows"]'), /^Person Lookup/u);
  const queue = () => document.querySelector('[data-queue-scroll]');
  await relay.waitFor(() => queue()?.textContent?.includes("No runs on this day") || undefined, "the empty Queue");
  relay.breakWorkerLaunch();
  const id = await relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
  await relay.ends(id, "interrupted");
  await relay.waitFor(() => queue()?.textContent?.includes("The worker could not start") || undefined, "the failed launch");
  await relay.waitFor(() => queue()?.querySelector('button[aria-label="Retry"]:enabled'), "the Queue Retry button");
  assert.match(queue()?.querySelector("[data-queue-time]")?.getAttribute("data-hover-label") ?? "", /^Added [0-9]/u);
  await relay.show(id);
  const logs = () => document.querySelector('[aria-label="Selected run logs"]');
  await relay.waitFor(() => logs()?.textContent?.includes("The worker could not start") || undefined, "the reason in Logs");
  const source = await relay.queueRow(id);
  assert.ok(source.failedLaunch && source.session.state === "present");
  assert.deepEqual(relay.stored.runs(), [{ runId: id, state: "terminal", outcome: "interrupted" }]);
  assert.equal(relay.stored.writeIntents(), 0);
  relay.worker.holdSearch();
  relay.repairWorkerLaunch();
  const next = await (async () => {
    try {
      await relay.press(logs, /^Retry$/u);
      const run = await relay.waitFor(() => relay.stored.runs().find(candidate => candidate.runId !== id), "the replacement run");
      await relay.waitFor(() => relay.worker.searchHeld() || undefined, "the replacement worker in the synthetic search");
      await relay.waitFor(() => historicalQueueRow(id, "running"), "the running replacement with the original Logs selected");
      return run;
    } finally {
      relay.worker.releaseSearch();
    }
  })();
  await relay.ends(next.runId, "done");
  const history = await relay.waitFor(() => historicalQueueRow(id, "done"), "the completed replacement with the original Logs selected");
  assert.ok(history.row.querySelector('button[aria-label="Retry"]') === null);
  await act(async () => { history.open.click(); });
  assert.equal(new URLSearchParams(location.search).get("run"), id);
  const retainedReason = () => [...(logs()?.querySelectorAll("p") ?? [])].find(node =>
    node.textContent === "The worker could not start. This run never began." && !node.closest(".invisible, .sr-only, [hidden], [aria-hidden=true]"));
  await relay.waitFor(retainedReason, "the original failure still open");
  await relay.show(id);
  await relay.waitFor(() => logs()?.querySelector('button[aria-label="View data"]'), "Logs on the reopened interrupted attempt");
  await relay.waitFor(retainedReason, "the retained reason after reopening");
  assert.ok(logs()?.querySelector('button[aria-label="Retry"]') === null);
  await relay.press(logs, /^View data$/u);
  await relay.waitFor(() => logs()?.querySelector('button[aria-label="View logs"]'), "the explicit Data selection");
  assert.ok(retainedReason() === undefined);
  await relay.press(logs, /^View logs$/u);
  await relay.waitFor(retainedReason, "the retained reason after returning to Logs");
  assert.equal((await relay.client.readProfileSession()).state, "active");
  assert.equal((await relay.client.runDetail(next.runId)).header.retryOf, id);
  const replacement = await relay.queueRow(next.runId);
  assert.ok(replacement.session.state === "present");
  assert.equal(replacement.session.sessionId, source.session.sessionId);
  assert.equal(replacement.itemId, source.itemId);
  assert.deepEqual(relay.stored.runs().map(run => run.outcome), ["interrupted", "done"]);
  assert.deepEqual(relay.stored.runCommands(id, "retry").map(command => command.state), ["applied"]);
  assert.equal((await relay.queueRow(id)).actions.some(action => action.kind === "command" && action.command === "retry"), false);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

type HeldPanel = { day: DashboardDayWire; panel: Extract<RunPanel, { state: "available" }> };
type PanelDelivery = { last?: RunPanel; held?: HeldPanel };

function holdPanelUpdates(envelope: DashboardStreamEnvelope, runId: string, delivery: PanelDelivery) {
  if (envelope.type !== "change" && envelope.type !== "snapshot") return envelope;
  const original = (row: StreamRow) => row.model === "run-panel" && row.key === runId;
  if (!delivery.held) {
    const row = envelope.rows.find(original);
    if (row?.model === "run-panel") delivery.last = row.value;
    return envelope;
  }
  if (envelope.type === "change") return { ...envelope, rows: envelope.rows.filter(row => !original(row)) };
  const { day, panel } = delivery.held;
  const { payload } = envelope;
  assert.equal(payload.day, day.day);
  assert.equal(payload.descriptorHash, day.descriptorHash);
  assert.equal(payload.projectionGeneration, day.projectionGeneration);
  assert.equal(payload.snapshotCursor, envelope.cursor);
  const queue = payload.queueSurfaces.find(row => row.runId === runId);
  assert.ok(queue && runDetailMatches(panel.detail, queue));
  const matching = envelope.rows.filter(original);
  assert.equal(matching.length, 1);
  assert.ok(matching[0]?.model === "run-panel" && matching[0].value.state === "available");
  const rows = envelope.rows.map(row => original(row) ? { ...row, value: panel } : row);
  return DashboardStreamEnvelopeSchema.parse({ ...envelope, rows });
}

function holdPanelStream(response: Response, runId: string, delivery: PanelDelivery): Response {
  assert.ok(response.body);
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let rest = "";
  return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      const frames = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
      rest = frames.pop() ?? "";
      for (const frame of frames) {
        const start = frame.indexOf("data: ");
        if (start === -1) {
          output.enqueue(encoder.encode(`${frame}\n\n`));
          continue;
        }
        const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(frame.slice(start + 6)));
        const next = holdPanelUpdates(envelope, runId, delivery);
        const outgoing = next === envelope ? frame : `${frame.slice(0, start)}data: ${JSON.stringify(next)}`;
        output.enqueue(encoder.encode(`${outgoing}\n\n`));
      }
    },
  })), response);
}

it("retires failed-launch Retry from cached Logs when Queue withdraws it at the same revision", async () => {
  const relay = await world.open();
  relay.breakWorkerLaunch();
  const id = await relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
  await relay.ends(id, "interrupted");
  const send = globalThis.fetch.bind(globalThis);
  let freshQueue = Promise.withResolvers<void>();
  const delivery: PanelDelivery = {};
  let observed: DashboardDayState | undefined;
  let pauseQueue = false, refreshRequested = false, detailReads = 0;
  function QueueRefreshControl() {
    const binding = useDashboardCommandBinding();
    useLayoutEffect(() => { observed = binding?.authority.dayState; }, [binding]);
    return createElement("button", { onClick: () => binding?.authority.dayState.refresh() }, "Refresh Queue fixture");
  }
  const stream = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const route = new URL(url instanceof Request ? url.url : url);
    const servesDay = route.pathname === "/events/v1" && route.origin === relay.origin;
    if (servesDay && pauseQueue) {
      refreshRequested = true;
      await freshQueue.promise;
    }
    const response = await send(url, init);
    const selected = route.searchParams.get("topics")?.split(",").includes(`run:${id}`);
    return servesDay && selected && response.ok ? holdPanelStream(response, id, delivery) : response;
  });
  try {
    const day = systemClock.todayLocal();
    const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: (url, init) => {
      const route = new URL(url, relay.origin);
      if (delivery.held && (route.pathname === `/api/v1/runs/${encodeURIComponent(id)}` ||
        (route.pathname === "/api/v1/runs/panels" && route.searchParams.get("ids")?.split(",").includes(id)))) {
        detailReads++;
        assert.fail("The held Logs panel must come from the original stream delivery");
      }
      const headers = new Headers(init?.headers);
      headers.set("origin", relay.origin);
      return fetch(url, { ...init, headers });
    } });
    const queueRow = async () => {
      const row = (await client.dashboardDay(day)).queueSurfaces.find(candidate => candidate.runId === id);
      assert.ok(row);
      return row;
    };
    window.history.replaceState(null, "", `/?day=${day}&run=${id}`);
    await screen.mountSurface(client, createElement(DashboardApp, {
      workflowComposition: () => ({ sources: WORKFLOW_SOURCES, harness: { Host: QueueRefreshControl } }),
    }));
    await loadLazyPages();
    const logs = () => document.querySelector('[aria-label="Selected run logs"]');
    const form = () => logs()?.querySelector('form[aria-label="The worker could not start"]');
    const retry = () => [...(logs()?.querySelectorAll("button") ?? [])].find(button =>
      button.textContent === "Retry" || button.getAttribute("aria-label") === "Retry");
    await relay.waitFor(() => retry()?.disabled === false || undefined, "the original Retry in Logs");
    const originalForm = form(), originalRetry = retry();
    assert.ok(originalForm && originalRetry);
    const source = await queueRow();
    pauseQueue = true;
    await relay.press(() => document.body, /^Refresh Queue fixture$/u);
    await relay.waitFor(() => refreshRequested || undefined, "the held Queue refresh");
    assert.equal(document.querySelector(".dashboard-queue-column")?.getAttribute("aria-busy"), "true");
    assert.ok(form() === originalForm);
    assert.ok(retry() === originalRetry);
    assert.ok(originalForm.closest('.invisible, .sr-only, [hidden], [aria-hidden="true"], [inert]') === null);
    assert.equal(originalRetry.disabled, true);
    assert.deepEqual(relay.stored.runCommands(id, "retry"), []);
    pauseQueue = false;
    freshQueue.resolve();
    await relay.waitFor(() => retry()?.disabled === false || undefined, "Retry after fresh Queue confirms it");
    assert.ok(form() === originalForm);
    const action = source.actions.find(candidate => candidate.key === "retry-launch");
    assert.ok(action?.kind === "command" && action.command === "retry");
    const target = { runId: id, expectedVersion: source.rowRevision };
    const command = composeCommandRequest(action, target, { actorId: "local-operator", source: "queue", retryRow: source, commandId: randomUUID() });
    assert.ok(command.state === "ready");
    assert.equal((await relay.client.readProfileSession()).state, "active");
    assert.ok(observed?.day.state === "loaded");
    const confirmed = observed.day.value;
    const original = confirmed.queueSurfaces.find(row => row.runId === id);
    const panel = delivery.last;
    assert.ok(original && panel?.state === "available");
    assert.deepEqual(observed.rows.runPanel(id), panel);
    assert.ok(observed.rows.logsConfirmed(id));
    assert.ok(runDetailMatches(panel.detail, original));
    assert.equal(panel.detail.rowRevision, source.rowRevision);
    assert.deepEqual(original.actions.find(candidate => candidate.key === "retry-launch"), action);
    const decision = panel.detail.decision;
    assert.ok(decision?.type === "failed-retryable");
    assert.ok(decision.options.some(option => option.id === "retry-launch" &&
      option.send.via === "row-action" && option.send.actionKey === "retry-launch"));
    delivery.held = { day: confirmed, panel };
    relay.repairWorkerLaunch();
    assert.equal((await relay.client.executeCommand(command.request)).state, "applied");
    const next = await relay.waitFor(() => relay.stored.runs().find(candidate => candidate.runId !== id), "the other client's replacement");
    await relay.ends(next.runId, "done");
    const updated = await queueRow();
    assert.equal(updated.rowRevision, source.rowRevision);
    assert.equal(updated.actions.some(candidate => candidate.key === "retry-launch"), false);
    await relay.waitFor(() => historicalQueueRow(id, "done"), "Queue to show the replacement while Logs keeps the original panel");
    const pane = logs();
    assert.ok(pane);
    const assertWithdrawnRetry = (expected: "loaded" | "loading") => {
      const state = observed;
      assert.ok(state && state.day.state !== "failed");
      assert.equal(state.day.state, expected);
      const frame = state.day.state === "loaded" ? state.day.value : state.day.kept?.value;
      const row = frame?.queueSurfaces.find(candidate => candidate.runId === id);
      assert.ok(row && runDetailMatches(panel.detail, row));
      assert.equal(row.actions.some(candidate => candidate.key === "retry-launch"), false);
      if (state.day.state === "loaded") assert.deepEqual(state.rows.runPanel(id), panel);
      assert.equal(detailReads, 0);
      assert.ok(logs() === pane);
      assert.ok(retry() === undefined);
      assert.ok(form() === null);
      assert.match(pane.textContent ?? "", /The worker could not start\. This run never began\./u);
    };
    assertWithdrawnRetry("loaded");
    freshQueue = Promise.withResolvers<void>();
    refreshRequested = false;
    pauseQueue = true;
    await relay.press(() => document.body, /^Refresh Queue fixture$/u);
    await relay.waitFor(() => refreshRequested || undefined, "the held Queue refresh after withdrawal");
    assert.equal(document.querySelector(".dashboard-queue-column")?.getAttribute("aria-busy"), "true");
    assertWithdrawnRetry("loading");
    pauseQueue = false;
    freshQueue.resolve();
    await relay.waitFor(() => document.querySelector(".dashboard-queue-column:not([aria-busy])"), "the refreshed Queue after withdrawal");
    assertWithdrawnRetry("loaded");
    assert.deepEqual(relay.stored.runs().map(run => run.outcome), ["interrupted", "done"]);
    assert.deepEqual(relay.stored.runCommands(id, "retry").map(command => command.state), ["applied"]);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    pauseQueue = false;
    freshQueue.resolve();
    try {
      await screen.dispose();
    } finally {
      stream.mockRestore();
    }
  }
}, 180_000);

it("reconciles a lost failed-launch Retry with the same command after its replacement completes", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  relay.breakWorkerLaunch();
  const id = await relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
  await relay.ends(id, "interrupted");
  await relay.show(id);
  const logs = () => document.querySelector('[aria-label="Selected run logs"]');
  const notice = () => logs()?.querySelector('[data-log-notices]');
  await relay.waitFor(() => logs()?.textContent?.includes("This run never began.") || undefined, "the original Logs on the admitted dashboard");
  const source = await relay.queueRow(id);
  assert.ok(source.failedLaunch && source.session.state === "present");
  assert.equal((await relay.client.readProfileSession()).state, "active");
  relay.repairWorkerLaunch();

  const transport = globalThis.fetch;
  const release = Promise.withResolvers<void>();
  const posts: string[] = [], replies: string[] = [];
  const wired = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const response = await transport(url, init);
    if (init?.method !== "POST" || new URL(url instanceof Request ? url.url : url).pathname !== "/api/v1/commands" || typeof init.body !== "string") return response;
    const request = CommandRequestSchema.parse(JSON.parse(init.body));
    if (request.family !== "run" || request.type !== "retry" || request.target.runId !== id) return response;
    posts.push(init.body);
    const reply = CommandResultSchema.parse(await response.clone().json());
    replies.push(reply.state);
    if (posts.length !== 1) return response;
    await release.promise;
    throw new TypeError("synthetic lost Retry response");
  });
  try {
    await relay.press(logs, /^Retry$/u);
    const next = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== id), "the replacement from the original Retry");
    await relay.ends(next.runId, "done");
    await relay.waitFor(() => replies[0] === "applied" || undefined, "the accepted Retry reply held by the transport");
    assert.equal(posts.length, 1);
    const request = CommandRequestSchema.parse(JSON.parse(posts[0]));
    assert.ok(request.family === "run" && request.type === "retry");
    assert.deepEqual(request.target, { runId: id, expectedVersion: source.rowRevision });
    const updated = await relay.queueRow(id);
    assert.equal(updated.rowRevision, source.rowRevision);
    assert.equal(updated.actions.some(action => action.kind === "command" && action.command === "retry"), false);
    release.resolve();

    await relay.waitFor(() => notice()?.textContent?.includes("Retry not confirmed yet") || undefined, "the unconfirmed Retry");
    await relay.waitFor(() => logs() && !logs()?.querySelector('button[aria-label="Retry"]') || undefined, "the fresh Retry action to disappear from Logs");
    await relay.press(() => notice() ?? null, /^Send the same Retry again$/u);
    await relay.waitFor(() => replies.length === 2 && !notice() || undefined, "the exact Retry to reconcile");
    assert.deepEqual(replies, ["applied", "already-applied"]);
    assert.deepEqual(posts, [posts[0], posts[0]]);
    assert.match(logs()?.textContent ?? "", /This run never began\./u);
    const history = await relay.waitFor(() => historicalQueueRow(id, "done"), "the completed replacement after reconciling Retry");
    assert.ok(history.row.querySelector('button[aria-label="Retry"]') === null);
    assert.equal((await relay.client.runDetail(next.runId)).header.retryOf, id);
    const replacement = await relay.queueRow(next.runId);
    assert.ok(replacement.session.state === "present");
    assert.equal(replacement.session.sessionId, source.session.sessionId);
    assert.equal(replacement.itemId, source.itemId);
    assert.equal(replacement.attempt, source.attempt + 1);
    assert.deepEqual(relay.stored.runs(), [
      { runId: id, state: "terminal", outcome: "interrupted" },
      { runId: next.runId, state: "terminal", outcome: "done" },
    ]);
    assert.deepEqual(relay.stored.runCommands(id, "retry"), [{ commandId: request.commandId, state: "applied" }]);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    release.resolve();
    wired.mockRestore();
  }
}, 180_000);

it.each([
  { reply: "delivered", toast: "The worker could not start" },
  { reply: "lost", toast: "Start recorded" },
])("keeps Retry available after a failed first sidebar launch with a $reply reply", async ({ reply, toast }) => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  relay.breakWorkerLaunch();
  await relay.show();
  await relay.press(() => document.querySelector('nav[aria-label="Workflows"]'), /^Start run: Person Lookup$/u);
  const dialog = () => document.querySelector('[role="dialog"].launch-dialog');
  const input = await relay.waitFor(() => dialog()?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)"), "the Person Lookup input");
  const descriptor: { set?: (this: HTMLTextAreaElement, value: string) => void } | undefined = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setter = descriptor?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(input, EXECUTOR_EID);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await relay.press(dialog, /^Next$/u);
  const transport = globalThis.fetch;
  const release = Promise.withResolvers<void>();
  const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const response = await transport(url, init);
    if (init?.method === "POST" && new URL(url instanceof Request ? url.url : url).pathname === "/api/v1/commands") {
      await release.promise;
      if (reply === "lost") throw new TypeError("synthetic lost Start response");
    }
    return response;
  });
  const messages = () => [...document.querySelectorAll('[data-slot="toast"]')].map(message => message.textContent ?? "");
  try {
    await relay.press(dialog, /^Start run$/u);
    const run = await relay.waitFor(() => relay.stored.runs()[0], "the first submitted run");
    await relay.ends(run.runId, "interrupted");
    await relay.waitFor(() => document.querySelector(`[data-demo-row-id="${run.runId}"]`)?.textContent?.includes("The worker could not start") || undefined,
      "the interrupted run from the day stream");
    release.resolve();
    await relay.waitFor(() => messages().find(message => message.includes(toast)), "the first launch notification");
    assert.equal(messages().some(message => message.includes("Run started")), false);
    const commands = sent.mock.calls.filter(([url, init]) => init?.method === "POST" && new URL(url instanceof Request ? url.url : url).pathname === "/api/v1/commands");
    assert.equal(commands.length, 1);
  } finally {
    release.resolve();
    sent.mockRestore();
  }
  const [source] = relay.stored.runs();
  assert.ok(source);
  const row = () => document.querySelector(`[data-demo-row-id="${source.runId}"]`);
  await relay.waitFor(() => row()?.querySelector('button[aria-label="Retry"]:enabled'), "Retry in Queue");
  const open = await relay.waitFor(() => row()?.querySelector<HTMLButtonElement>("[data-queue-open]"), "the interrupted row");
  await act(async () => { open.click(); });
  const logs = () => document.querySelector('[aria-label="Selected run logs"]');
  await relay.waitFor(() => logs()?.textContent?.includes("This run never began.") || undefined, "the failed launch reason");
  await relay.waitFor(() => [...logs()?.querySelectorAll("button:enabled") ?? []].find(button => button.textContent === "Retry"), "Retry in Logs");
  assert.deepEqual(relay.stored.startOutcomes(), [{ workflow: "person-lookup", state: "applied", code: null }]);
  assert.deepEqual(relay.stored.runs(), [{ runId: source.runId, state: "terminal", outcome: "interrupted" }]);
  assert.deepEqual(relay.stored.runCommands(source.runId, "retry"), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);
