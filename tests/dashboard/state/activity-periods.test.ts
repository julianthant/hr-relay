// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { createServedClock, ServedClockContext, type ServedClock } from "../../../src/dashboard/state/served-clock.js";
import { createActivityQueries } from "../../../src/dashboard/client/queries/activity-queries.js";
import { createDashboardTransport } from "../../../src/dashboard/client/transport.js";
import { changeRunData, clientOf, selection, sources } from "../../support/helpers/dashboard/activity-wiring-fixtures.js";

it("keeps a pending population for its last reader and discards a departed range's late reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const a = selection();
  const b = selection([{ status: "failed" }], "2026-08-02");
  const c = selection([{ status: "done" }], "2026-08-03");
  const client = clientOf(a);
  const pending = Promise.withResolvers<typeof a>();
  const reads = vi.mocked(client.activityPopulation);
  reads.mockResolvedValueOnce(a).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(c);
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ runs, workflows }: { runs: typeof a; workflows: typeof a }) {
    state = useActivityWiring(client, runs.report, null, {
      sources, enabled: true, periods: { workflows: workflows.report, assistant: a.report },
    });
    return null;
  }
  const show = (runs: typeof a, workflows: typeof a) => act(async () => root.render(createElement(Probe, { runs, workflows })));
  try {
    await show(a, a);
    await show(b, a);
    await show(b, b);
    await show(c, b);
    assert.equal(reads.mock.calls.length, 3);
    const signal = reads.mock.calls[1][2];
    assert.ok(signal && !signal.aborted);
    assert.equal(state!.workflows.blocked, true);
    assert.equal(state!.exportReady, true);
    await show(c, c);
    assert.equal(signal.aborted, true);
    await act(async () => pending.resolve(b));
    const { data, workflows, assistant } = state!;
    assert.ok(data.state === "loaded" && workflows.data.state === "loaded");
    assert.equal(data.report.range.from, c.report.from);
    assert.equal(workflows.data.report === data.report, true);
    assert.equal(assistant.usage?.range.from, a.report.from);
    assert.equal(vi.mocked(client.activityReport).mock.calls.length, 0);
    assert.equal(reads.mock.calls.length, 3);
    await state!.exportCsv();
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls[0][0] === c, true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

function retainedWeek(served?: ServedClock) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const week = selection();
  const other = selection([], "2026-08-02");
  const client = clientOf(week);
  const reads = vi.mocked(client.activityPopulation);
  reads.mockResolvedValueOnce(week).mockResolvedValueOnce(other);
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ runs }: { runs: typeof week }) {
    state = useActivityWiring(client, runs.report, null, {
      sources, enabled: true, periods: { workflows: week.report, assistant: week.report },
    });
    return null;
  }
  const show = async (runs: typeof week) => {
    await act(async () => root.render(createElement(ServedClockContext.Provider, { value: served }, createElement(Probe, { runs }))));
    return state;
  };
  const dispose = async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  };
  return { client, week, other, show, reads, dispose };
}

it("refuses a late Runs export after leaving and returning to a week retained by Workflows", async () => {
  const { client, week, other, show, reads, dispose } = retainedWeek();
  const csv = vi.mocked(client.exportActivityPopulationCsv);
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof csv>>>();
  csv.mockReturnValueOnce(pending.promise);
  try {
    const first = await show(week);
    const download = first.exportCsv();
    await show(other);
    const back = await show(week);
    assert.equal(reads.mock.calls.length, 2);
    pending.resolve(await back.exportCsv());
    await assert.rejects(download);
    assert.equal(csv.mock.calls.length, 2);
  } finally {
    await dispose();
  }
});

it("holds an expired shared week on reentry until one visible refresh replaces both reports", async () => {
  const { client, week, other, show, reads, dispose } = retainedWeek();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const refresh = Promise.withResolvers<typeof week>();
  reads.mockReturnValueOnce(refresh.promise);
  try {
    await show(week);
    await show(other);
    clock.mockReturnValue(900_000);
    visibility.mockReturnValue("hidden");
    const held = await show(week);
    assert.ok(held.data.state === "loaded" && held.workflows.data.state === "loaded");
    assert.equal(held.data.report.total, 3);
    assert.equal(held.workflows.data.report === held.data.report, true);
    assert.ok(held.reading && held.workflows.blocked && !held.exportReady);
    await assert.rejects(held.exportCsv());
    assert.equal(vi.mocked(client.exportActivityPopulationCsv).mock.calls.length, 0);
    assert.equal(reads.mock.calls.length, 2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    const pending = await show(week);
    assert.ok(!pending.exportReady && pending.workflows.blocked);
    assert.equal(reads.mock.calls.length, 3);
    await act(async () => refresh.resolve(selection([{ status: "done" }])));
    const current = await show(week);
    assert.ok(current.data.state === "loaded" && current.workflows.data.state === "loaded");
    assert.equal(current.data.report.total, 1);
    assert.equal(current.workflows.data.report === current.data.report, true);
    assert.ok(current.exportReady && !current.workflows.blocked);
    assert.equal(reads.mock.calls.length, 3);
  } finally {
    visibility.mockRestore();
    clock.mockRestore();
    await dispose();
  }
});

it("locks a shared week after 16 other ranges evict its lifetime and refreshes once when visible", async () => {
  const { week, other, show, reads, dispose } = retainedWeek();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const refresh = Promise.withResolvers<typeof week>();
  try {
    await show(week);
    await show(other);
    for (let day = 16; day <= 30; day++) {
      const range = { ...other, report: { ...other.report, from: `2026-07-${day}` } };
      reads.mockResolvedValueOnce(range);
      await show(range);
    }
    reads.mockReturnValueOnce(refresh.promise);
    visibility.mockReturnValue("hidden");
    const held = await show(week);
    assert.ok(held.data.state === "loaded" && held.data.report.total === 3);
    assert.ok(held.reading && held.workflows.blocked && !held.exportReady);
    await assert.rejects(held.exportCsv());
    assert.equal(reads.mock.calls.length, 17);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(reads.mock.calls.length, 18);
    assert.ok((await show(week)).workflows.blocked);
    await act(async () => refresh.resolve(selection([])));
    const fresh = await show(week);
    assert.ok(fresh.data.state === "loaded" && fresh.data.report.total === 0);
    assert.ok(fresh.exportReady && !fresh.workflows.blocked);
    assert.equal(reads.mock.calls.length, 18);
  } finally {
    visibility.mockRestore();
    await dispose();
  }
});

it("reuses a seven-minute-old population only until its signed expiry on the served clock", async () => {
  const elapsed = vi.spyOn(performance, "now").mockReturnValue(0);
  const { week, other, show, reads, dispose } = retainedWeek(createServedClock("2026-08-07T12:07:00Z"));
  const refresh = Promise.withResolvers<typeof week>();
  reads.mockReturnValueOnce(refresh.promise);
  try {
    await show(week);
    await show(other);
    elapsed.mockReturnValue(479_999);
    assert.ok((await show(week)).exportReady);
    assert.equal(reads.mock.calls.length, 2);
    await show(other);
    elapsed.mockReturnValue(480_000);
    const expired = await show(week);
    assert.ok(expired.reading && expired.workflows.blocked && !expired.exportReady);
    assert.equal(reads.mock.calls.length, 3);
  } finally {
    elapsed.mockRestore();
    await dispose();
  }
});

it.each(["invalidation", "Retry"])("reads only the Assistant summary after a shared population leaves on %s", async trigger => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const week = selection();
  const other = selection([], "2026-08-02");
  const initial = Promise.withResolvers<Response>();
  const summary = Promise.withResolvers<Response>();
  const reads: string[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const transport = createDashboardTransport({ baseUrl: "http://localhost", fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    reads.push(pathname + search);
    signals.push(init?.signal);
    if (reads.length === 1) return initial.promise;
    if (reads.length === 2) return Response.json(other);
    return summary.promise;
  } });
  const client = { ...clientOf(week), ...createActivityQueries(transport) };
  const root = createRoot(document.createElement("div"));
  let state: ReturnType<typeof useActivityWiring>;
  function Probe({ full, attempt }: { full: typeof week; attempt: number }) {
    state = useActivityWiring(client, full.report, null, {
      sources, enabled: true, periods: { workflows: full.report, assistant: { ...week.report, attempt } },
    });
    return null;
  }
  const show = (full: typeof week, attempt = 0) => act(async () => root.render(createElement(Probe, { full, attempt })));
  const path = "/api/v1/reports/activity";
  const shared = [path + "/population?from=2026-08-01&to=2026-08-07", path + "/population?from=2026-08-02&to=2026-08-07"];
  try {
    await show(week);
    await show(other);
    assert.deepEqual(reads, shared);
    assert.equal(signals[0]?.aborted, false);
    assert.ok(state!.assistant.reading && state!.exportReady && !state!.workflows.blocked);
    await act(async () => initial.resolve(trigger === "Retry" ? Response.error() : Response.json(week)));
    assert.equal(state!.assistant.failed, trigger === "Retry");
    assert.equal(state!.assistant.usage?.range.from, trigger === "Retry" ? undefined : week.report.from);
    assert.deepEqual(reads, shared);
    visibility.mockReturnValue("hidden");
    if (trigger === "Retry") await show(other, 1);
    else {
      await act(async () => changeRunData(client, week.report.from));
      await act(async () => changeRunData(client, week.report.from));
    }
    assert.deepEqual(reads, shared);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.deepEqual(reads, [...shared, path + "?from=2026-08-01&to=2026-08-07"]);
    assert.ok(state!.assistant.reading && state!.exportReady && !state!.workflows.blocked);
    if (trigger === "Retry") {
      await act(async () => summary.resolve(Response.json(week.report)));
      assert.equal(state!.assistant.usage?.range.from, week.report.from);
      assert.ok(!state!.assistant.failed && !state!.assistant.reading);
    } else {
      assert.equal(state!.assistant.usage?.range.from, week.report.from);
      await act(async () => root.render(null));
      assert.equal(signals[2]?.aborted, true);
      await act(async () => summary.resolve(Response.json(week.report)));
    }
    assert.equal(reads.length, 3);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
