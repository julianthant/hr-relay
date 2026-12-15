import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { measureRunDetailReads } from "../../../scripts/bench/run-detail-lane.js";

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

async function serve(stalled: string) {
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (path.startsWith(stalled)) {
      held.push(response);
      if (path.startsWith("/events/v1")) {
        streams.push(path);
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
