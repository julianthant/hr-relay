// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";
import { armG4QueueClick, readG4QueueClick } from "../../../scripts/bench/read-lanes-queue-ready.js";

const targetDay = "2026-01-08";
const topic = "/events/v1?topics=dashboard-day:" + targetDay;
const readySelector = '#queue:not([aria-busy="true"]) [data-queue-open]';

function startClick(timeout = 1_000) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 20));
  document.body.innerHTML = '<button id="day"></button><section id="queue"><button data-queue-open></button></section>';
  history.replaceState(null, "", "/?day=2026-01-07");
  const day = document.querySelector("#day");
  const queue = document.querySelector("#queue");
  if (day === null || queue === null) throw new Error("Queue fixture missing");
  armG4QueueClick(day, { day: targetDay, readySelector, timeout });
  day.dispatchEvent(new Event("pointerup"));
  return queue;
}

async function readTiming() {
  const reading = readG4QueueClick();
  await vi.advanceTimersByTimeAsync(16);
  return reading;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("records the first ready frame when driver observation arrives 500 ms later", async () => {
  const queue = startClick();
  queue.setAttribute("aria-busy", "true");
  history.replaceState(null, "", "/?day=" + targetDay);
  await fetch(topic, { headers: { accept: "text/event-stream" } });
  await vi.advanceTimersByTimeAsync(48);
  queue.removeAttribute("aria-busy");
  await vi.advanceTimersByTimeAsync(516);

  const click = await readTiming();
  expect(click.end - click.start).toBeGreaterThanOrEqual(48);
  expect(click.end - click.start).toBeLessThan(80);
  expect(click.driverObservedAt - click.end).toBeGreaterThanOrEqual(500);
});

it("waits for the app stream and a non-busy target row after the companion succeeds", async () => {
  const queue = startClick();
  history.replaceState(null, "", "/?day=" + targetDay);
  await fetch(topic);
  await vi.advanceTimersByTimeAsync(64);
  queue.setAttribute("aria-busy", "true");
  await fetch(topic, { headers: { accept: "text/event-stream" } });
  await vi.advanceTimersByTimeAsync(64);
  queue.removeAttribute("aria-busy");
  await vi.advanceTimersByTimeAsync(516);

  const click = await readTiming();
  expect(click.end - click.start).toBeGreaterThanOrEqual(128);
  expect(click.end - click.start).toBeLessThan(160);
});

it("times out if the requested day never presents a row", async () => {
  const queue = startClick(80);
  queue.replaceChildren();
  history.replaceState(null, "", "/?day=" + targetDay);
  await fetch(topic, { headers: { accept: "text/event-stream" } });

  const missing = expect(readG4QueueClick()).rejects.toThrow("read-lanes-g4-queue-ready-timeout");
  await vi.advanceTimersByTimeAsync(96);
  await missing;
});

it("keeps a genuinely late target frame when the driver observes the page earlier", async () => {
  const queue = startClick();
  history.replaceState(null, "", "/?day=" + targetDay);
  queue.setAttribute("aria-busy", "true");
  await fetch(topic, { headers: { accept: "text/event-stream" } });

  const reading = readG4QueueClick();
  await vi.advanceTimersByTimeAsync(832);
  queue.removeAttribute("aria-busy");
  await vi.advanceTimersByTimeAsync(16);

  const click = await reading;
  expect(click.end - click.start).toBeGreaterThan(800);
  expect(click.driverObservedAt - click.start).toBeLessThan(100);
});

it("arms the serialized pointer callback without the TypeScript loader's Node helpers", () => {
  const source = readFileSync(new URL("../../../scripts/bench/read-lanes-queue-ready.ts", import.meta.url), "utf8");
  const compiled = transformSync(source, { loader: "ts", format: "cjs", target: "esnext", keepNames: true }).code;
  const loaded: { exports: Record<string, unknown> } = { exports: {} };
  runInNewContext(compiled, { module: loaded, exports: loaded.exports });
  const arm = loaded.exports.armG4QueueClick;
  if (typeof arm !== "function") throw new Error("Missing browser callback");
  const node = { addEventListener(_name: string, pointerUp: () => void) { pointerUp(); } };
  const page = {
    node, target: { day: targetDay, readySelector, timeout: 1_000 },
    window: { fetch }, performance: { timeOrigin: 0, now: () => 0 },
    requestAnimationFrame: () => 1, setTimeout: () => 1, clearTimeout: () => undefined,
  };

  expect(() => runInNewContext(`(${Function.prototype.toString.call(arm)})(node, target)`, page)).not.toThrow();
  expect(page.window).toHaveProperty("relayG4Click", 0);
});
