import { runBench } from "./bench-result.js";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { CDPSession, Page, Request } from "playwright";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { requestCapture, type Capture, type Ledger } from "./dashboard-checkpoint-captures.js";
import type { BenchBrowserSession } from "./clone-browser.js";

export const CHECKPOINT_SCREENS = ["Queue", "Run Detail with Logs", "Assistant", "OCR review", "Settings"] as const;
type CheckpointScreen = typeof CHECKPOINT_SCREENS[number];
export const RUN_DETAIL_READY = Object.freeze({
  copy: { selector: '[aria-label="Selected run logs"] [aria-label="Run logs"] [aria-label]', endpoint: "first labelled log entry" },
  seeded: { selector: '[aria-label="Selected run logs"] [aria-label="Run logs"] time', endpoint: "first log row" },
} as const);
export type CheckpointTargets = { data: keyof typeof RUN_DETAIL_READY; logs: { runId: string; day: string }; review: { runId: string; day: string } };
type ScreenOpen = { open: { url: string } | { click: string }; ready: string; absent?: string; timeout: number };
export type DayStreamTiming = { requestEpochMs: number; responseEpochMs: number };
export type ScreenRead = { screen: CheckpointScreen; read: "first" | "warm"; ms: number; startEpochMs: number; endEpochMs: number };

const LongTasksSchema = z.array(z.strictObject({ atEpochMs: z.number(), ms: z.number() }));
const longTaskKey = "relayCheckpointLongTasks";
const readyTimeoutMs = 60_000;
const traceCategories = ["devtools.timeline", "v8.execute", "disabled-by-default-devtools.timeline", "disabled-by-default-v8.cpu_profiler"];

export function timeScreenOpen({ open, ready, absent, timeout }: ScreenOpen): Promise<number> {
  const started = performance.now();
  if ("url" in open) {
    const state: unknown = history.state;
    history.pushState(state, "", open.url);
    dispatchEvent(new PopStateEvent("popstate", { state }));
  } else {
    const control = document.querySelector<HTMLElement>(open.click);
    if (control === null) return Promise.reject(new Error("checkpoint-screen-control-missing"));
    control.click();
  }
  return new Promise<number>((resolve, reject) => {
    const probe = {
      visible(this: void, selector: string) {
        return Array.from(document.querySelectorAll(selector)).some(node => node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0);
      },
      check(this: void) {
        if (probe.visible(ready) && (absent === undefined || !probe.visible(absent))) requestAnimationFrame(() => { resolve(performance.now() - started); });
        else if (performance.now() - started > timeout) reject(new Error("checkpoint-screen-ready-timeout"));
        else requestAnimationFrame(probe.check);
      },
    };
    requestAnimationFrame(probe.check);
  });
}

export function checkpointSteps({ data, logs, review }: CheckpointTargets): readonly { screen: CheckpointScreen; step: Omit<ScreenOpen, "timeout"> }[] {
  const query = (values: Record<string, string>) => `/?${new URLSearchParams(values).toString()}`;
  return [
    { screen: "Run Detail with Logs", step: { open: { url: query({ day: logs.day, run: logs.runId }) },
      ready: RUN_DETAIL_READY[data].selector } },
    { screen: "Assistant", step: { open: { click: "[data-assistant-launcher]" },
      ready: '[aria-label="Assistant conversation"]', absent: '[aria-label="Loading chat"]' } },
    { screen: "OCR review", step: { open: { url: query({ day: review.day, run: review.runId, section: "review" }) },
      ready: '[aria-label="OCR records"] [aria-label^="Record "]' } },
    { screen: "Settings", step: { open: { url: query({ day: logs.day, settings: "" }) }, ready: "#dashboard-settings-content [data-settings-path]", absent: "[data-settings-loading]" } },
    { screen: "Queue", step: { open: { url: "/" }, ready: '[aria-label="Queue"] [data-queue-scroll]' } },
  ];
}

export function saveCheckpointTrace(path: string, events: readonly unknown[], completion: { dataLossOccurred: boolean }): void {
  runBench("checkpoint-trace-data-loss", { dataLossOccurred: z.literal(false) }, { dataLossOccurred: completion.dataLossOccurred });
  writeFileSync(path, JSON.stringify({ traceEvents: events }), { mode: 0o600, flag: "wx" });
}

async function endTrace(cdp: CDPSession, signal: AbortSignal, name: string) {
  const complete = Promise.withResolvers<{ dataLossOccurred: boolean }>();
  const interrupted = Promise.withResolvers<never>();
  const stop = () => { interrupted.reject(new Error(`checkpoint-trace-incomplete: ${name}`)); };
  const timer = setTimeout(stop, readyTimeoutMs);
  signal.addEventListener("abort", stop, { once: true });
  cdp.once("Tracing.tracingComplete", complete.resolve);
  try {
    if (signal.aborted) stop();
    const [, completion] = await Promise.race([
      Promise.all([cdp.send("Tracing.end"), complete.promise]), interrupted.promise,
    ]);
    return completion;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    cdp.off("Tracing.tracingComplete", complete.resolve);
  }
}

async function traced(cdp: CDPSession, path: string, run: () => Promise<void>, options: { captures: Ledger; signal: AbortSignal }): Promise<void> {
  const { captures, signal } = options;
  const entry = requestCapture(captures, basename(path));
  const chunks: Capture[] = [];
  const events: unknown[] = [];
  const collect = (chunk: { value: unknown[] }) => {
    const part = requestCapture(captures, `${entry.name} chunk ${String(chunks.length + 1)}`, "trace chunk");
    part.data = chunk.value;
    chunks.push(part);
    events.push(...chunk.value);
  };
  cdp.on("Tracing.dataCollected", collect);
  try {
    await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: traceCategories } }, { timeout: readyTimeoutMs, signal });
    let completion;
    try { await run(); } finally { completion = await endTrace(cdp, signal, entry.name); }
    saveCheckpointTrace(path, events, completion);
    for (const chunk of chunks) chunk.state = "measured";
    entry.state = "measured";
  } finally {
    cdp.off("Tracing.dataCollected", collect);
  }
}

export const checkpointTraceFile = (screen: CheckpointScreen) => `trace-${screen.toLowerCase().replaceAll(" ", "-")}.json`;

async function loadQueue(page: Page, url: string, ready: string): Promise<number> {
  const started = systemClock.monotonicMs();
  await page.goto(url, { waitUntil: "commit" });
  await page.locator(ready).first().waitFor();
  return systemClock.monotonicMs() - started;
}

type StreamEvent = "request" | "response";
type StreamRequest = Pick<Request, "url">;
export function watchFirstDayStream(subscribe: (event: StreamEvent, listener: (request: StreamRequest) => void) => void, nowMs: () => number) {
  let first: { request: StreamRequest; requestEpochMs: number } | undefined;
  let responseEpochMs: number | undefined;
  subscribe("request", request => {
    if (!first && new URL(request.url()).pathname === "/events/v1") first = { request, requestEpochMs: nowMs() };
  });
  subscribe("response", request => {
    if (request === first?.request) responseEpochMs ??= nowMs();
  });
  return (queueVisibleMs: number): DayStreamTiming | undefined => {
    if (!first || responseEpochMs === undefined || responseEpochMs < first.requestEpochMs || responseEpochMs > queueVisibleMs) return undefined;
    return { requestEpochMs: first.requestEpochMs, responseEpochMs };
  };
}

function watchQueueStream(page: Page) {
  return watchFirstDayStream((event, listener) => {
    if (event === "request") page.on("request", listener);
    else page.on("response", response => { listener(response.request()); });
  }, () => systemClock.nowMs());
}

async function closeAssistant(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Close assistant", exact: true }).click();
  await page.locator('[aria-label="Assistant conversation"]').waitFor({ state: "hidden" });
}

type WalkOptions = {
  captures: Ledger; warmReads: number; traceDirectory?: string; afterQueue?: () => Promise<void>;
};

export async function walkCheckpointScreens(session: BenchBrowserSession, targets: CheckpointTargets, options: WalkOptions) {
  const { page, context, origin } = session;
  page.setDefaultTimeout(readyTimeoutMs);
  let failures = 0;
  page.on("pageerror", () => { failures++; });
  page.on("crash", () => { failures++; });
  await context.addInitScript(key => {
    const tasks: { atEpochMs: number; ms: number }[] = [];
    Reflect.set(window, key, tasks);
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) tasks.push({ atEpochMs: performance.timeOrigin + entry.startTime, ms: entry.duration });
    }).observe({ type: "longtask", buffered: true });
  }, longTaskKey);
  const cdp = options.traceDirectory === undefined ? undefined : await context.newCDPSession(page);
  const reads: ScreenRead[] = [];
  let dayStream: DayStreamTiming | undefined;
  const readStream = watchQueueStream(page);
  const record = async (screen: CheckpointScreen, run: () => Promise<number>) => {
    const read = reads.some(entry => entry.screen === screen) ? "warm" : "first";
    const measure = async () => {
      const startEpochMs = systemClock.nowMs();
      const ms = await run();
      const endEpochMs = systemClock.nowMs();
      if (screen === "Queue" && read === "first") dayStream = readStream(endEpochMs);
      reads.push({ screen, read, ms, startEpochMs, endEpochMs });
    };
    if (cdp !== undefined && options.traceDirectory !== undefined && read === "first") {
      await traced(cdp, join(options.traceDirectory, checkpointTraceFile(screen)), measure, { captures: options.captures, signal: session.signal });
    } else await measure();
  };
  const steps = checkpointSteps(targets);
  const queue = steps.find(entry => entry.screen === "Queue");
  if (queue === undefined || !("url" in queue.step.open)) throw new Error("checkpoint-queue-step-missing");
  const queueUrl = origin + queue.step.open.url;
  await record("Queue", () => loadQueue(page, queueUrl, queue.step.ready));
  if (options.afterQueue) await options.afterQueue();
  for (let pass = 0; pass <= options.warmReads; pass++) {
    for (const { screen, step } of steps) {
      session.signal.throwIfAborted();
      await record(screen, () => page.evaluate(timeScreenOpen, { ...step, timeout: readyTimeoutMs }).catch((error: unknown) => {
        throw new Error(`checkpoint-screen-open-failed: ${screen}`, { cause: error });
      }));
      if (screen === "Assistant") await closeAssistant(page);
    }
  }
  const longTasks = LongTasksSchema.parse(await page.evaluate(key => Reflect.get(window, key) as unknown, longTaskKey));
  if (failures > 0) throw new Error("checkpoint-screen-page-error");
  return { reads, longTasks, dayStream };
}
