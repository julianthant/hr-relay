// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { RUN, detail, longPage, page, selection } from "../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { bound, commandBindingFixture, openStore } from "../../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../../support/helpers/dashboard/run-wiring-harness.js";
import { panelLogs } from "../../../support/helpers/dashboard/serve-run-panel.js";
import { spokenText } from "../../../support/helpers/dashboard/spoken-text.js";
import { DAY, hello, snapshotEnvelope } from "./subscription.harness.js";

const mount = mountRunWiring();

it("shows a repeated note once without another request and makes one fresh request for a missing note", async () => {
  const requests: (string | null)[] = [];
  const reconnect: (() => void)[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    requests.push(new Headers(init?.headers).get("last-event-id"));
    assert.equal(new URL(String(url)).pathname, "/events/v1");
    const body = new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  } });
  const { binding } = commandBindingFixture();
  const rows = openStore();
  const subscription = client.subscribeDay({ day: DAY, run: RUN, rows, onDay: () => {}, onState: () => {},
    schedule: (_, run) => {
      reconnect.push(run);
      return () => {};
    },
  });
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
  try {
    await mount(bound(client, { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } }, selection()));
    await send(hello("pc:5"), snapshot("pc:5", 1));
    assert.match(spokenText(document.body), /Authoritative note 0/u);
    const note = { type: "run-notes", runId: RUN, projectionGeneration: 7, notes: page(RUN, 1).notes };
    await send(note, note, confirmation, confirmation);
    assert.equal(spokenText(document.body).match(/Authoritative note 1/gu)?.length, 1);
    assert.deepEqual(requests, [null]);
    assert.equal(reconnect.length, 0);
    await send({ ...confirmation, cursor: "pc:7", after: "pc:6", logsThrough: { runId: RUN, position: 3 } });
    assert.equal(reconnect.length, 1);
    await act(async () => reconnect[0]());
    assert.deepEqual(requests, [null, null]);
    await send(hello("pc:8"), snapshot("pc:8", 3));
    assert.match(spokenText(document.body), /Entry 2/u);
    assert.doesNotMatch(spokenText(document.body), /Authoritative note 1/u);
  } finally {
    subscription.close();
    for (const stream of streams) stream.close();
  }
});
