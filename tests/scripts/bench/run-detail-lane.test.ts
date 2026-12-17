import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { measureRunDetailReads, summarizePanels, withClose } from "../../../scripts/bench/run-detail-lane.js";

const RUN_ID = "run-stalled";
const DAY = "2026-12-14";
const RESET_FRAME = `data: ${JSON.stringify({ type: "reset-required", reason: "cursor-expired", cursor: "pc:7" })}\n\n`;
const held: ServerResponse[] = [];
const streams: string[] = [];
let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  for (const response of held.splice(0)) response.destroy();
  streams.splice(0);
  await close?.();
  close = undefined;
});

async function serve(stalled: string, refusal?: object) {
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (path.startsWith(stalled)) {
      held.push(response);
      if (path.startsWith("/events/v1")) {
        streams.push(path);
        if (refusal !== undefined && streams.length === 1) {
          response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify(refusal));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (streams.length === 1) response.write(RESET_FRAME);
      }
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise(resolve => {
    server.close(() => { resolve(); });
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

it.each([
  ["a route read", `/api/v1/runs/${RUN_ID}/logs`, new RegExp(`GET /api/v1/runs/${RUN_ID}/logs after \\d+ ms of 150 ms`, "u")],
  ["the run panel stream", "/events/v1", new RegExp(`GET /events/v1\\?topics=dashboard-day%3A${DAY}%2Crun%3A${RUN_ID} after \\d+ ms of 150 ms`, "u")],
])("names %s and its elapsed time when the request stalls past its deadline", async (_name, stalled, named) => {
  const origin = await serve(stalled);
  const failure = await measureRunDetailReads(origin, RUN_ID, DAY, 150).then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toMatch(/^run-detail-bench-request-timeout: /u);
  expect((failure as Error).message).toMatch(named);
  expect((failure as Error).cause).toMatchObject({ name: "TimeoutError" });
}, 30_000);

it("reopens the run panel stream after reset-required within the same deadline and names the reset", async () => {
  const origin = await serve("/events/v1");
  await expect(measureRunDetailReads(origin, RUN_ID, DAY, 150)).rejects.toThrow(/ of 150 ms; resets: 1; envelopes: reset-required:cursor-expired$/u);
  expect(streams).toHaveLength(2);
  expect(new Set(streams).size).toBe(1);
}, 30_000);

const REFUSAL = { state: "error", code: "DASHBOARD_SNAPSHOT_OVERTAKEN", message: "The dashboard is catching up. Trying again.", retryable: true };

it("reopens the stream after a valid retryable snapshot refusal", async () => {
  const origin = await serve("/events/v1", REFUSAL);
  await expect(measureRunDetailReads(origin, RUN_ID, DAY, 150)).rejects
    .toThrow(/ of 150 ms; resets: 1; envelopes: 503:DASHBOARD_SNAPSHOT_OVERTAKEN$/u);
  expect(streams).toHaveLength(2);
}, 30_000);

it.each([
  ["only a code and flag", { code: REFUSAL.code, retryable: true }],
  ["an unknown field", { ...REFUSAL, detail: "unexpected" }],
  ["another code", { ...REFUSAL, code: "DASHBOARD_READ_FAILED" }],
  ["a refusal that is not retryable", { ...REFUSAL, retryable: false }],
])("fails on the first request for a 503 with %s", async (_name, refusal) => {
  const origin = await serve("/events/v1", refusal);
  const failure = await measureRunDetailReads(origin, RUN_ID, DAY, 150).then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ message: "run-detail-bench-stream-status: 503", cause: refusal });
  expect(streams).toHaveLength(1);
}, 30_000);

it("reports the trial failure and the shutdown failure when both fail", async () => {
  const trial = new Error("trial-timeout"), shutdown = new Error("stop-deadline");
  const failure = await withClose(() => Promise.reject(trial), () => Promise.reject(shutdown))
    .then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({ message: "trial-timeout; shutdown also failed: stop-deadline", errors: [trial, shutdown], cause: shutdown });
});

it("passes a lone trial or shutdown failure through unchanged and closes once", async () => {
  const trial = new Error("trial-timeout"), shutdown = new Error("stop-deadline");
  let closed = 0;
  const close = () => { closed += 1; };
  await expect(withClose(() => Promise.reject(trial), close)).rejects.toBe(trial);
  await expect(withClose(() => Promise.resolve("done"), close)).resolves.toBe("done");
  expect(closed).toBe(2);
  await expect(withClose(() => Promise.resolve("done"), () => Promise.reject(shutdown))).rejects.toBe(shutdown);
});

it("summarises every trial and the trials without stream retries separately", () => {
  const trials = ([[298, 0], [404, 1], [38, 0], [1_385, 3], [26, 0]] as const).map(([panelMs, streamResets]) => ({ panelMs, streamResets }));
  expect(summarizePanels(trials)).toEqual({
    allTrials: { trials: 5, minMs: 26, medianMs: 298, maxMs: 1_385 },
    withoutRetries: { trials: 3, minMs: 26, medianMs: 38, maxMs: 298 },
    trialsWithRetries: 2,
  });
  expect(summarizePanels([{ panelMs: 404, streamResets: 1 }, { panelMs: 10, streamResets: 2 }])).toEqual({
    allTrials: { trials: 2, minMs: 10, medianMs: 207, maxMs: 404 },
    withoutRetries: { trials: 0 },
    trialsWithRetries: 2,
  });
});

it("reports every finished trial before a shutdown failure escapes", async () => {
  const events: unknown[] = [];
  const trials = [{ panelMs: 14, streamResets: 1 }, { panelMs: 9, streamResets: 0 }];
  const shutdown = new Error("log-writer-commit-timeout");
  await expect(withClose(() => Promise.resolve(trials), () => {
    events.push("close");
    throw shutdown;
  }, result => { events.push(result); })).rejects.toBe(shutdown);
  expect(events).toEqual([trials, "close"]);
});
