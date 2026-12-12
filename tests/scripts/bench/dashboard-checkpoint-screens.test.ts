import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { CHECKPOINT_SCREENS, checkpointSteps, checkpointTraceFile, RUN_DETAIL_READY, saveCheckpointTrace, SEEDED_SKIPPED_SCREENS, timeScreenOpen, watchFirstDayStream } from "../../../scripts/bench/dashboard-checkpoint-screens.js";

const targets = {
  data: "copy" as const,
  logs: { runId: "11111111-1111-4111-8111-111111111111", day: "2026-01-07" },
  review: { runId: "22222222-2222-4222-8222-222222222222", day: "2026-01-08" },
};

function serializedOpen(): string {
  const loaderEnv = { ...process.env };
  delete loaderEnv.NODE_OPTIONS;
  return execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    'import { timeScreenOpen } from "./scripts/bench/dashboard-checkpoint-screens.ts"; process.stdout.write(timeScreenOpen.toString());',
  ], { encoding: "utf8", timeout: 20_000, env: loaderEnv });
}

function page(visibleAfterFrames: number) {
  let now = 0, frames = 0;
  const pushed: string[] = [];
  const events: string[] = [];
  return {
    pushed, events,
    performance: { now: () => now },
    history: { state: null, pushState(_state: unknown, _title: string, url: string) { pushed.push(url); } },
    PopStateEvent: class {
      readonly type: string;
      constructor(type: string) { this.type = type; }
    },
    dispatchEvent(event: { type: string }) { events.push(event.type); },
    document: {
      querySelector: () => null,
      querySelectorAll: () => frames >= visibleAfterFrames ? [{ getBoundingClientRect: () => ({ width: 10, height: 10 }) }] : [],
    },
    requestAnimationFrame(callback: () => void) {
      frames++;
      now += 16;
      queueMicrotask(callback);
    },
  };
}

it("opens every screen once per pass and ends on the Queue", () => {
  const steps = checkpointSteps(targets);
  expect(steps.map(entry => entry.screen).toSorted()).toEqual([...CHECKPOINT_SCREENS].toSorted());
  expect(steps.at(-1)).toMatchObject({ screen: "Queue", step: { open: { url: "/" } } });
  expect(steps[2]?.step.open).toEqual({ url: "/?day=2026-01-08&run=22222222-2222-4222-8222-222222222222&section=review" });
  expect(checkpointTraceFile("Run Detail with Logs")).toBe("trace-run-detail-with-logs.json");
});

it.each([
  ["copy", '[aria-label="Selected run logs"] [aria-label="Run logs"] [aria-label]', "first labelled log entry"],
  ["seeded", '[aria-label="Selected run logs"] [aria-label="Run logs"] time', "first log row"],
] as const)("ends the %s Run Detail read at its own endpoint", (data, selector, endpoint) => {
  const logs = checkpointSteps({ ...targets, data }).find(entry => entry.screen === "Run Detail with Logs");
  expect(logs?.step.ready).toBe(selector);
  expect(RUN_DETAIL_READY[data].endpoint).toBe(endpoint);
});

it("skips the OCR review screen when no review run is seeded", () => {
  expect(checkpointSteps({ data: "seeded", logs: targets.logs }).map(entry => entry.screen)).not.toContain("OCR review");
  expect(SEEDED_SKIPPED_SCREENS).toEqual(["OCR review"]);
});

it("times a route change in the page without the TypeScript loader's helpers", async () => {
  expect(serializedOpen()).toContain(timeScreenOpen.name);
  const world = page(3);
  const elapsed: unknown = await runInNewContext(`(${serializedOpen()})(step)`, { ...world, step: { open: { url: "/?day=2026-01-07" }, ready: "#ready", timeout: 1_000 } });
  expect(world.pushed).toEqual(["/?day=2026-01-07"]);
  expect(world.events).toEqual(["popstate"]);
  expect(elapsed).toBe(64);
});

it("fails loud when the screen never becomes ready or its control is missing", async () => {
  const open = serializedOpen();
  const never = page(Number.POSITIVE_INFINITY);
  await expect(runInNewContext(`(${open})(step)`, { ...never, step: { open: { url: "/" }, ready: "#ready", timeout: 100 } }))
    .rejects.toThrow("checkpoint-screen-ready-timeout");
  await expect(runInNewContext(`(${open})(step)`, { ...page(0), step: { open: { click: "#missing" }, ready: "#ready", timeout: 100 } }))
    .rejects.toThrow("checkpoint-screen-control-missing");
});

function streamCapture() {
  const listeners = new Map<string, (request: { url(): string }) => void>();
  let now = 100;
  const readStream = watchFirstDayStream((event, listener) => { listeners.set(event, listener); }, () => now);
  const first = { url: () => "http://127.0.0.1:1/events/v1?day=2026-01-07" };
  const emit = (event: string, request: typeof first, at: number) => {
    now = at;
    listeners.get(event)?.(request);
  };
  return { emit, first, timing: (queueVisibleMs = now) => readStream(queueVisibleMs) };
}

it("times the first day stream from its request to its response", () => {
  const { emit, first, timing } = streamCapture();
  emit("request", { url: () => "http://127.0.0.1:1/api/v1/bootstrap" }, 50);
  expect(timing()).toBeUndefined();
  emit("request", first, 100);
  const retry = { ...first };
  emit("request", retry, 200);
  emit("response", retry, 250);
  expect(timing(300)).toBeUndefined();
  emit("response", first, 350);
  expect(timing(350)).toEqual({ requestEpochMs: 100, responseEpochMs: 350 });
  const next = { url: () => "http://127.0.0.1:1/events/v1?day=2026-01-08" };
  emit("request", next, 900);
  emit("response", next, 900);
  expect(timing()).toEqual({ requestEpochMs: 100, responseEpochMs: 350 });
});

it("leaves stream windows unmeasured when the first response arrives after Queue paint", () => {
  const { emit, first, timing } = streamCapture();
  emit("request", first, 100);
  emit("response", first, 351);
  expect(timing(350)).toBeUndefined();
});

it("saves usable trace samples only after a loss-free completion", () => {
  const directory = mkdtempSync(join(tmpdir(), "checkpoint-trace-"));
  const path = join(directory, "trace.json");
  const events = [{ name: "ProfileChunk", args: { data: {
    cpuProfile: { nodes: [{ id: 1, callFrame: { functionName: "render" } }], samples: [1] }, timeDeltas: [100],
  } } }];
  try {
    expect(() => saveCheckpointTrace(path, events, { dataLossOccurred: true })).toThrow("checkpoint-trace-data-loss");
    expect(existsSync(path)).toBe(false);
    saveCheckpointTrace(path, events, { dataLossOccurred: false });
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ traceEvents: events }));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
