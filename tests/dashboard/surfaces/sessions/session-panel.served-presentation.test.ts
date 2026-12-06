// @vitest-environment jsdom
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { WORKER_STOP_REASON_LABEL } from "../../../../src/dashboard/surfaces/sessions/worker-stop-reason-label.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { showEnded } from "../../../support/helpers/dashboard/sessions-host.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { sessionsFromDay } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { DashboardDayWireSchema, WorkerCardWireSchema, UnavailableWorkerCardWireSchema } from "../../../../src/models/dashboard/projection.js";
import { uuidOf } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { SessionPanelWithToasts, catalog, now, WORKER_ENTRY, dayWith, harness } from "../../../support/helpers/dashboard/sessions-served-fixture.js";

it("shows the served setup refusal on the Sessions card before any browser opens", () => {
  const base = dayWith();
  const day = DashboardDayWireSchema.parse({ ...base, workerCards: [{ ...base.workerCards[0], state: "failed",
    stopReason: "setup-refused", failureCode: "DUO_READY_CREDENTIAL_REQUIRED", endedAt: now, browserRequirements: undefined }] });
  const view = sessionsFromDay(day, catalog, now);
  assert.equal(view.state, "ready");
  const [worker] = view.workers;
  assert.equal(worker?.state, "failed");
  assert.equal(worker?.browsersNote, "Duo isn't set up. Set it up in Settings.");
  assert.deepEqual(worker?.browsers, []);
});

it("serves all six phases from exact current rows, omits unsupported timelines and never invents subject", () => {
  const base = dayWith();
  for (const state of ["running", "starting", "idle", "waiting", "paused", "failed"] as const) {
    const day = DashboardDayWireSchema.parse({ ...base, workerCards: [{ ...base.workerCards[0], state, ...(state === "failed" ? { endedAt: now, stopReason: "crashed" } : {}) }] });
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

it.each(["present", "unavailable"] as const)("renders starting browser requirements as Not opened from served %s authority with no observations", async requirementState => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness();
  const requirements = requirementState === "present" ? { state: "present", systems: ["ucpath", "kuali"] }
    : { state: "unavailable", reason: "Launch-time browser requirements are unavailable" };
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...h.day().workerCards[0], state: "starting", browsers: [], browserRequirements: requirements }] }));
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} })));
    const article = host.querySelector("article"); assert(article);
    if (requirementState === "present") {
      assert.deepEqual([...article.querySelectorAll("li")].map(item => item.textContent), ["UCPathNot opened", "KualiNot opened"]);
      const view = sessionsFromDay(h.day(), catalog, now); assert(view.state === "ready");
      assert.equal(new Set(view.workers[0].browsers.map(browser => browser.id)).size, 2);
      assert(view.workers[0].browsers.every(browser => browser.state === "unopened"));
      assert.equal(h.day().workerCards[0].browsers.length, 0, "required slots never mint physical sessions");
    } else {
      assert.doesNotMatch(article.textContent ?? "", /Launch-time browser requirements are unavailable/);
      assert.match(article.textContent ?? "", /No browser sessions open/);
      assert.equal(article.querySelectorAll("li").length, 0);
    }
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
    for (const state of ["idle", "starting", "failed", "running", "waiting", "paused"] as const) {
      h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, state, currentRun: { state: "absent", reason: "No current claimed run" },
        ...(state === "failed" ? { endedAt: now, stopReason: "crashed" } : {}) }] }));
      await act(async () => render()); await showEnded();
      assert.doesNotMatch(host.textContent ?? "", /No current claimed run|Run timeline is not served|No steps are served|states unavailable/);
      assert.equal(host.querySelector('[role="progressbar"]') === null, true);
      if (state === "idle") { assert.match(host.textContent ?? "", /Idle/); assert.match(host.textContent ?? "", /No run assigned/); }
      if (state === "starting") assert.match(host.textContent ?? "", /Starting.*No run assigned/s);
      if (state === "failed") assert(host.textContent?.includes("Its run is no longer on record."));
    }
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("distinguishes unopened browser requirements from observed unavailable health", async () => {
  const day = dayWith(); const card = day.workerCards[0];
  for (const [state, expected] of [["idle", "unopened"], ["starting", "unopened"]] as const) {
    const view = sessionsFromDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card, state,
      browserRequirements: { state: "present", systems: ["crm", "ucpath"] }, browsers: [] }] }), catalog, now);
    assert(view.state === "ready");
    assert.deepEqual(view.workers[0].browsers.map(browser => [browser.label, browser.state]), [["CRM", expected], ["UCPath", expected]]);
    assert.equal(view.workers[0].problem, undefined);
  }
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
  const closed = sessionsFromDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card,
    browserRequirements: { state: "present", systems: ["crm", "ucpath"] }, browsers: [], closedBrowserSystems: ["crm"] }] }), catalog, now);
  assert.ok(closed.state === "ready");
  assert.deepEqual(closed.workers[0].browsers.map(browser => [browser.label, browser.state]), [["CRM", "closed"], ["UCPath", "unopened"]]);
});

it("shows a crashed worker's catalog failure text and falls back to the generic line without a code", () => {
  const day = dayWith(); const card = { ...day.workerCards[0], state: "failed", endedAt: now, stopReason: "crashed", browsers: [] };
  const bottomLine = (extra: object) => {
    const view = sessionsFromDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card, ...extra }] }), catalog, now);
    assert.ok(view.state === "ready"); assert.equal(view.workers[0].state, "failed"); return view.workers[0].problem;
  };
  assert.equal(bottomLine({ failureCode: "BROWSER_ROOT_UNAVAILABLE" }), ERROR_CATALOG.BROWSER_ROOT_UNAVAILABLE.text);
  assert.equal(bottomLine({}), "Its run is no longer on record.");
});

it("distinguishes an intentionally stopped worker after restart from a crashed worker", () => {
  const day = dayWith(); const card = day.workerCards[0];
  for (const stopReason of ["operator", "shutdown", "crashed"] as const) {
    const view = sessionsFromDay(DashboardDayWireSchema.parse({ ...day, workerCards: [{ ...card,
      state: "failed", endedAt: now, stopReason, browsers: [] }] }), catalog, now);
    assert.ok(view.state === "ready");
    assert.equal(view.workers[0].state, stopReason === "crashed" ? "failed" : "stopped");
    assert.equal(view.workers[0].action, { operator: "You stopped this worker.", shutdown: "Relay shut down.", crashed: "Worker stopped unexpectedly." }[stopReason]);
    assert.equal(view.workers[0].problem, "Its run is no longer on record.");
  }
});

it("shows the served last values of a settled worker, sign-in, wait activity, unavailable reasons and an unbuildable sibling", () => {
  const day = dayWith(); const card = day.workerCards[0]; const row = day.queueSurfaces.find(run => run.workflowId === card.workflowId); assert(row);
  const parse = (workerCards: unknown[], extra: Record<string, unknown> = {}, queueSurfaces = day.queueSurfaces) => {

    const view = sessionsFromDay({ ...day, ...extra, workerCards: workerCards.map(entry => WorkerCardWireSchema.parse(entry)), queueSurfaces }, catalog, now); assert(view.state === "ready"); return view.workers;
  };
  const steps = [{ id: "a", label: "Open UCPath", state: "done" }, { id: "b", label: "Read the job summary", state: "pending" }, { id: "c", label: "Finish", state: "pending" }] as const;
  const closedBrowser = { sessionId: uuidOf(9400), system: "ucpath", openedAt: now };
  const [crashed, stopped] = parse([
    { ...card, state: "failed", endedAt: now, stopReason: "crashed", browsers: [], lastBrowsers: [closedBrowser], currentRun: { state: "absent", reason: "settled" },
      lastRun: { state: "present", runId: row.runId, traceId: row.traceId, step: { nodeId: "b", state: "open", startedAt: now } } },
    { ...card, workerId: "person-lookup-worker-2", member: { ...card.member, workerId: "person-lookup-worker-2", ordinal: 2, poolIndex: 2 }, state: "failed", endedAt: now, stopReason: "operator", browsers: [], currentRun: { state: "absent", reason: "settled" },
      lastRun: { state: "present", runId: row.runId, traceId: row.traceId, step: { nodeId: "b", state: "open", startedAt: now } } },
  ], {}, [{ ...row, pipeline: [...steps] }]);
  assert.deepEqual(crashed.browsers.map(browser => [browser.label, browser.state]), [["UCPath", "closed"]]);
  assert.equal(crashed.action, "Read the job summary");
  assert.deepEqual(crashed.timeline?.map(node => node.state), ["completed", "failed", "pending"]);
  assert.deepEqual(stopped.timeline?.map(node => node.state), ["completed", "paused", "pending"]);

  const observed = (system: string, signIn: string, observation?: unknown) => ({ sessionId: uuidOf(9410 + system.length), system, openedAt: now, signIn, ...(observation === undefined ? {} : { observation }) });
  const [signing] = parse([{ ...card, state: "waiting", waitingActivity: "authenticating", currentRun: { state: "absent", reason: "none" }, browserRequirements: { state: "present", systems: ["ucpath", "crm", "kuali"] },
    browsers: [observed("ucpath", "needs-duo"), observed("crm", "signed-out"), observed("kuali", "unknown", { state: "unavailable", reason: "Kuali did not answer" })] }]);
  assert.equal(signing.note, "Signing in");
  assert.equal(signing.action, "Preparing worker", "a waiting card without a run still has a top line");
  assert.deepEqual(signing.browsers.map(browser => [browser.label, browser.state, browser.reason]), [["UCPath", "needs-duo", undefined], ["CRM", "signed-out", undefined], ["Kuali", "unavailable", "Kuali did not answer"]]);

  for (const state of ["paused", "running"] as const) assert.notEqual(parse([{ ...card, state, currentRun: { state: "absent", reason: "none" } }])[0].action, "");
  const [idle] = parse([{ ...card, state: "idle", currentRun: { state: "absent", reason: "none" }, browsers: [], lastRun: { state: "present", runId: row.runId, traceId: row.traceId, outcome: "done", endedAt: now } }]);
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
