// @vitest-environment jsdom
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { WORKER_STOP_REASON_LABEL } from "../../../../src/dashboard/surfaces/sessions/worker-stop-reason-label.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { sessionsFromDay } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { DashboardDayWireSchema, WorkerCardWireSchema, UnavailableWorkerCardWireSchema } from "../../../../src/models/dashboard/projection.js";
import { uuidOf } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { SessionPanelWithToasts, catalog, now, WORKER_ENTRY, dayWith, harness } from "../../../support/helpers/dashboard/sessions-served-fixture.js";

it("serves all six phases from exact current rows, omits unsupported timelines and never invents subject", () => {
  const base = dayWith();
  for (const state of ["running", "starting", "idle", "waiting", "paused"] as const) {
    const day = DashboardDayWireSchema.parse({ ...base, workerCards: [{ ...base.workerCards[0], state }] });
    const view = sessionsFromDay(day, catalog, now); assert.equal(view.state, "ready");
    if (view.state !== "ready") throw new Error("expected ready");
    assert.equal(view.workers[0].state, state); assert.equal(view.workers[0].subject, undefined); assert.equal(view.workers[0].timeline, undefined);
  }
  const row = base.queueSurfaces[0];
  const day = DashboardDayWireSchema.parse({ ...base, workerCards: [{ ...base.workerCards[0], currentRun: { state: "present", runId: row.runId, traceId: row.traceId } }], queueSurfaces: [{ ...row, pipeline: [{ id: "actual", label: "Actual skipped step", state: "skipped" }] }] });
  const view = sessionsFromDay(day, catalog, now); assert.equal(view.state, "ready");
  if (view.state !== "ready") throw new Error("expected ready");
  assert.equal(view.workers[0].subject, row.title); assert.equal(view.workers[0].timeline, undefined); assert.match(view.workers[0].timelineUnavailable!, /unavailable/);
  assert.equal(sessionsFromDay({ ...day, workerAuthority: { state: "unavailable", reason: "authority missing", members: [] } }, catalog, now).state, "unavailable");
});

it("maps unavailable served authority/catalog to fixed text while retaining diagnostics without rendering them", async () => {
  const h = harness(); const privateReason = "private authority detail";
  const unavailable = DashboardDayWireSchema.parse({ ...h.day(), workerAuthority: { state: "unavailable", reason: privateReason, members: h.day().workerAuthority.members }, workerCards: [] });
  const view = sessionsFromDay(unavailable, catalog, now); assert.equal(view.state, "unavailable");
  if (view.state !== "unavailable") throw new Error("unavailable");
  assert.equal(view.reason, ERROR_CATALOG.SESSIONS_UNAVAILABLE.text); assert.equal(view.diagnostic, unavailable.workerAuthority);
  const missing = sessionsFromDay(h.day(), [], now); assert.equal(missing.state, "unavailable");
  if (missing.state !== "unavailable") throw new Error("unavailable");
  assert.equal(missing.reason, ERROR_CATALOG.SESSIONS_UNAVAILABLE.text);
  assert.deepEqual(missing.diagnostic, { code: "SESSION_WORKFLOW_UNREGISTERED", workflowId: "person-lookup" });
  assert.equal(WORKER_STOP_REASON_LABEL.crashed, ERROR_CATALOG.WORKER_CRASHED.text);
  assert.equal(WORKER_STOP_REASON_LABEL.operator, "stopped by you");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const error = new DashboardClientError({ kind: "network", message: "private transport diagnostic" });
  const base = h.binding();
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, open: true, onOpenChange() {}, binding: { ...base, dayState: { ...base.dayState, day: { state: "failed", error } } } })));
    assert.match(document.body.textContent ?? "", /Sessions are unavailable/); assert.doesNotMatch(document.body.textContent ?? "", /private transport diagnostic/);
    assert.equal(error.message, "private transport diagnostic");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("maps a cached ready card to fixed unavailable when the mounted catalog removes its registration", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); const binding = h.binding();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding, open: true, onOpenChange() {} })));
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 1);
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog: [], binding, open: true, onOpenChange() {} })));
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0);
    assert.match(document.body.textContent ?? "", /Sessions are unavailable/);
    assert.doesNotMatch(document.body.textContent ?? "", /SESSION_WORKFLOW_UNREGISTERED|person-lookup/);
    assert.equal(h.sent.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it.each(["outside-day", "empty", "skipped", "cancelled"] as const)("keeps the served current-run timeline refusal off the mounted active worker for %s", async scenario => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); const row = h.day().queueSurfaces.find(row => row.workflowId === h.day().workerCards[0].workflowId); assert(row);
  const pipeline = scenario === "empty" ? [] : [{ id: "served-step", label: "Served step", state: scenario === "outside-day" ? "active" : scenario }];
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...h.day().workerCards[0], state: "running", currentRun: { state: "present", runId: row.runId, traceId: row.traceId } }],
    queueSurfaces: scenario === "outside-day" ? [] : [{ ...row, pipeline }] }));
  const reason = scenario === "outside-day" ? "Run timeline is not served on this day" : scenario === "empty" ? "No steps are served for this run" : "The current timeline contains states unavailable in this view";
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} })));
    const article = host.querySelector("article"); assert(article);
    assert(!article.textContent?.includes(reason), "the served timeline refusal is a data gap, not card text");
    assert.equal((sessionsFromDay(h.day(), catalog, now) as Extract<ReturnType<typeof sessionsFromDay>, { state: "ready" }>).workers[0].timelineUnavailable, reason);
    assert.equal(article.querySelector('[role="progressbar"]') === null, true);
    assert.equal(h.sent.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("retains valid current-run timelines and ordinary no-run phases without rendering timeline refusal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); const card = h.day().workerCards[0];
  const row = h.day().queueSurfaces.find(row => row.workflowId === card.workflowId); assert(row);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const render = () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} }));
  try {
    h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, state: "running", currentRun: { state: "present", runId: row.runId, traceId: row.traceId } }],
      queueSurfaces: [{ ...row, pipeline: [{ id: "served-active", label: "Served active step", state: "active" }] }] }));
    await act(async () => render()); assert.equal(host.querySelector('[role="progressbar"]') === null, true);
    const served = sessionsFromDay(h.day(), catalog, now); assert(served.state === "ready");
    assert.deepEqual(served.workers[0].timeline, [{ id: "served-active", label: "Served active step", state: "active" }]);
    assert.doesNotMatch(host.textContent ?? "", /Run timeline is not served|No steps are served|states unavailable/);
    for (const state of ["idle", "starting", "running", "waiting", "paused"] as const) {
      h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, state, currentRun: { state: "absent", reason: "No current claimed run" } }] }));
      await act(async () => render());
      assert.doesNotMatch(host.textContent ?? "", /No current claimed run|Run timeline is not served|No steps are served|states unavailable/);
      assert.equal(host.querySelector('[role="progressbar"]') === null, true);
      if (state === "idle") { assert.match(host.textContent ?? "", /Idle/); assert.match(host.textContent ?? "", /No run assigned/); }
      if (state === "starting") assert.match(host.textContent ?? "", /Starting.*No run assigned/s);
    }
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("distinguishes unopened browser requirements from observed unavailable health", async () => {
  const day = dayWith(); const card = day.workerCards[0];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(day);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    for (const observation of [undefined, { state: "unavailable", reason: "Browser health was not served" },
      { state: "present", health: "unknown", observedAt: now, browserMode: "headed", configFingerprint: "a".repeat(64) },
      { state: "present", health: "failed", observedAt: now, browserMode: "headed", configFingerprint: "a".repeat(64) }]) {
      h.setDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card, state: "starting",
        browserRequirements: { state: "present", systems: ["crm", "ucpath"] }, browsers: [{ sessionId: uuidOf(9200), system: "crm", openedAt: now, observation }] }] }));
      const view = sessionsFromDay(h.day(), catalog, now); assert(view.state === "ready");
      assert.deepEqual(view.workers[0].browsers.map(browser => [browser.label, browser.state]), [["CRM", observation?.state === "present" && observation.health === "failed" ? "failed" : "unavailable"], ["UCPath", "unopened"]]);
      await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} })));
      assert.deepEqual([...host.querySelectorAll("article li")].map(item => item.textContent), [observation?.state === "present" && observation.health === "failed" ? "CRMFailed" : "CRMUnavailable", "UCPathNot opened"]);
      assert.match(host.querySelector("article")?.textContent ?? "", /Starting.*No run assigned/s);
      assert.equal(h.sent.length, 0);
    }
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("shows Opening during login, In use during a callback, and Closed after a CRM read closes", () => {
  const day = dayWith(); const card = day.workerCards[0];
  for (const [health, state, expected] of [["starting", "waiting", "starting"], ["unknown", "running", "active"]] as const) {
    const view = sessionsFromDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card, state,
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] },
      browsers: [{ sessionId: uuidOf(9290), system: "ucpath", openedAt: now,
        observation: { state: "present", health, observedAt: now, browserMode: "headed", configFingerprint: "a".repeat(64) } }] }] }), catalog, now);
    assert.ok(view.state === "ready");
    assert.deepEqual(view.workers[0].browsers.map(browser => [browser.label, browser.state]), [["CRM", "unopened"], ["UCPath", expected]]);
  }
});

it("shows the served last values of a settled worker, sign-in, wait activity, unavailable reasons and an unbuildable sibling", () => {
  const day = dayWith(); const card = day.workerCards[0]; const row = day.queueSurfaces.find(run => run.workflowId === card.workflowId); assert(row);
  const parse = (workerCards: unknown[], extra: Record<string, unknown> = {}, queueSurfaces = day.queueSurfaces) => {

    const view = sessionsFromDay({ ...day, ...extra, workerCards: workerCards.map(entry => WorkerCardWireSchema.parse(entry)), queueSurfaces }, catalog, now); assert(view.state === "ready"); return view.workers;
  };

  const observed = (system: string, signIn: string, observation?: unknown) => ({ sessionId: uuidOf(9410 + system.length), system, openedAt: now, signIn, ...(observation === undefined ? {} : { observation }) });
  const [signing] = parse([{ ...card, state: "waiting", waitingActivity: "authenticating", currentRun: { state: "absent", reason: "none" }, browserRequirements: { state: "present", systems: ["ucpath", "crm", "kuali"] },
    browsers: [observed("ucpath", "needs-duo"), observed("crm", "signed-out"), observed("kuali", "unknown", { state: "unavailable", reason: "Kuali did not answer" })] }]);
  assert.equal(signing.note, "Signing in");
  assert.equal(signing.action, "Preparing worker", "a waiting card without a run still has a top line");
  assert.deepEqual(signing.browsers.map(browser => [browser.label, browser.state, browser.reason]), [["UCPath", "needs-duo", undefined], ["CRM", "signed-out", undefined], ["Kuali", "unavailable", "Kuali did not answer"]]);

  for (const state of ["paused", "running"] as const) assert.notEqual(parse([{ ...card, state, currentRun: { state: "absent", reason: "none" } }])[0].action, "");
  const [idle] = parse([{ ...card, state: "idle", currentRun: { state: "absent", reason: "none" }, lastRun: { state: "present", runId: row.runId, traceId: row.traceId, outcome: "done", endedAt: now } }]);
  assert.equal(idle.problem, "Last run finished.");

  const sibling = { member: { ...card.member, workerId: "person-lookup-worker-2", ordinal: 2, poolIndex: 2 }, workerId: "person-lookup-worker-2", availability: { state: "unavailable", reason: "worker-card-unavailable" } };
  const workers = parse([card], { unavailableWorkerCards: [UnavailableWorkerCardWireSchema.parse(sibling)] });
  assert.deepEqual(workers.map(worker => [worker.label, worker.state]), [["Worker 1", card.state], ["Worker 2", "unavailable"]]);
});

it("keeps a system nickname's full name and an unavailable reason in the chip's text and reachable by keyboard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const day = dayWith(); const card = day.workerCards[0]; const h = harness(day);
  h.setDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card, state: "running", browserRequirements: { state: "present", systems: ["servicenow", "ucpath"] },
    browsers: [{ sessionId: uuidOf(9500), system: "servicenow", openedAt: now, observation: { state: "unavailable", reason: "ServiceNow did not answer" } }] }] }));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} })));
    const [chip, plain] = [...host.querySelectorAll("article li")];
    assert.equal(chip.textContent, "SNowUnavailable");
    assert.equal(chip.querySelector("[tabindex='0']")?.getAttribute("aria-label"), "ServiceNow. Unavailable. ServiceNow did not answer");
    assert.equal(plain.querySelector("[tabindex]") === null, true, "a chip with nothing to add is not a tab stop");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
