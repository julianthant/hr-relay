// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { useDashboardDay } from "../../../../src/dashboard/state/use-dashboard-day.js";
import { useRunWiring } from "../../../../src/dashboard/state/run-wiring-adapter.js";
import { DashboardStreamEnvelopeSchema } from "../../../../src/models/dashboard/subscription.js";
import { createDashboardClient, createRowStore, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { RUN, detail, longPage, page, selection } from "../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { bound, commandBindingFixture, TipClient } from "../../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../../support/helpers/dashboard/run-wiring-harness.js";
import { panelLogs } from "../../../support/helpers/dashboard/serve-run-panel.js";
import { spokenText } from "../../../support/helpers/dashboard/spoken-text.js";
import { DAY, hello, snapshotEnvelope } from "./subscription.harness.js";

const mount = mountRunWiring();

it.each(["alone", "with a later note"])("shows a repeated note once and recovers a missing note when confirmation arrives %s", async delivery => {
  const requests: (string | null)[] = [];
  const reconnect: (() => void)[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    assert.equal(new Headers(init?.headers).get("dashboard-logs-through"), "1");
    requests.push(new Headers(init?.headers).get("last-event-id"));
    assert.equal(new URL(String(url)).pathname, "/events/v1");
    const body = new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  } });
  const { binding } = commandBindingFixture();
  const client: DashboardClient = { ...transport, subscribeDay: input => transport.subscribeDay({ ...input,
    schedule: (_, run) => {
      reconnect.push(run);
      return () => {};
    },
  }) };
  const selected = selection();
  let shown: string[] = [];
  function Logs() {
    const dayState = useDashboardDay(DAY, binding.authority.epoch, binding.scope.actorId, { run: RUN });
    const current = { ...binding, authority: { ...binding.authority, day: DAY, dayState } };
    const run = useRunWiring(client, selected, current);
    shown = [dayState.day.state, run.state, typeof run.onDecision];
    return bound(client, current, selected);
  }
  const send = async (...frames: object[]) => act(async () => {
    const stream = streams.at(-1);
    assert.ok(stream);
    stream.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")));
  });
  const snapshot = (cursor: string, logsPosition: number) => ({ ...snapshotEnvelope(cursor, []), rows: [{
    model: "run-panel", key: RUN, value: { state: "available", detail: detail(), logs: panelLogs(logsPosition === 1 ? page() : longPage(logsPosition)), logsPosition, sections: [] },
  }] });
  const confirmation = { type: "change", topic: "dashboard-day", cursor: "pc:6", after: "pc:5", position: 1,
    logsThrough: { runId: RUN, position: 2 }, rows: [] };
  const root = await mount(createElement(TipClient, { client, children: createElement(Logs) }));
  try {
    await send(hello("pc:5"), snapshot("pc:5", 1));
    assert.match(spokenText(document.body), /Authoritative note 0/u);
    const note = { type: "run-notes", runId: RUN, projectionGeneration: 7, notes: page(RUN, 1).notes };
    await send(note, note, confirmation, confirmation);
    assert.equal(spokenText(document.body).match(/Authoritative note 1/gu)?.length, 1);
    assert.deepEqual(requests, [null]);
    assert.equal(reconnect.length, 0);
    assert.deepEqual(shown, ["loaded", "loaded", "function"]);
    const feed = document.querySelector("[aria-label='Run logs']");
    assert.ok(feed);
    feed.scrollTop = 120;
    const later = { ...note, notes: longPage(1, 3).notes };
    const position = delivery === "alone" ? 3 : 4;
    const gap = { ...confirmation, cursor: "pc:7", after: "pc:6", logsThrough: { runId: RUN, position } };
    if (delivery === "alone") await send(gap);
    else await send(later, gap);
    assert.deepEqual(shown, ["loading", "loading", "undefined"]);
    assert.ok(document.querySelector("[aria-label='Run logs']") === feed);
    assert.equal(feed.scrollTop, 120);
    assert.doesNotMatch(spokenText(document.body), /Entry 0/u);
    assert.equal(reconnect.length, 1);
    await act(async () => reconnect[0]());
    assert.deepEqual(requests, [null, null]);
    await send(hello("pc:8"), { type: "health", state: "live" });
    assert.deepEqual(shown, ["loading", "loading", "undefined"]);
    assert.ok(document.querySelector("[aria-label='Run logs']") === feed);
    assert.equal(feed.scrollTop, 120);
    assert.match(spokenText(document.body), /Authoritative note 1/u);
    await send(snapshot("pc:8", position));
    assert.deepEqual(shown, ["loaded", "loaded", "function"]);
    assert.match(spokenText(document.body), /Entry 2/u);
    assert.doesNotMatch(spokenText(document.body), /Authoritative note 1/u);
    await send({ type: "change", topic: "dashboard-day", cursor: "pc:9", after: "pc:8", position: 2, rows: snapshot("pc:9", 5).rows });
    assert.match(spokenText(document.body), /Entry 4/u);
    await send({ ...confirmation, cursor: "pc:10", after: "pc:9", logsThrough: { runId: RUN, position: 6 } });
    await act(async () => reconnect[1]());
    await send(hello("pc:11", 8));
    assert.doesNotMatch(spokenText(document.body), /Entry 4/u);
  } finally {
    await act(async () => root.unmount());
    await act(async () => { for (const stream of streams) stream.close(); });
  }
});

it("appends a consecutive note without revisiting earlier delivered notes", () => {
  const rows = createRowStore();
  rows.open(RUN);
  rows.apply([{ model: "run-panel", key: detail().runId, value: { state: "available", detail: detail(), logs: panelLogs(page()), logsPosition: 1, sections: [] } }]);
  let reads = 0;
  for (const note of longPage(32, 1).notes) {
    const frame = DashboardStreamEnvelopeSchema.parse({ type: "run-notes", runId: RUN, projectionGeneration: 7, notes: [note] });
    assert.ok(frame.type === "run-notes");
    const [next] = frame.notes;
    let kept = false;
    rows.applyRunNotes({ ...frame, notes: [{ ...next, get native() {
      if (kept) reads++;
      return next.native;
    } }] });
    kept = true;
  }
  const panel = rows.runPanel(RUN);
  assert.ok(panel?.state === "available");
  assert.equal(panel.logs.rows.length, 33);
  assert.equal(panel.logsPosition, 33);
  assert.equal(reads, 0);
});
