import { writeFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { type holdDashboardSkeletonRead, SKELETON_READ_HOLD_MS } from "../support/helpers/dashboard/smoke/hold-dashboard-skeleton-read.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const SKELETON = '[data-slot="skeleton"]';
const REPORT = 'section[aria-label="Analytics report"]';
export const RUNS_SECTION = `${REPORT} section[aria-label="Runs"]`;
export const REPORT_TOOLBAR = `${REPORT} .ds-toolbar-row`;
export const OPEN_RUNS = { selector: `${REPORT} button`, text: "Open runs" };

type Hold = Awaited<ReturnType<typeof holdDashboardSkeletonRead>>;
type ElementTarget = { selector: string; text?: string };
type Scene = {
  pendingRegion?: string;
  bounds?: { pending: string; settled: string };
  keep?: ElementTarget;
  focus?: string;
  checkSessionBar?: boolean;
  feedback?: ElementTarget;
  analyticsPeriod?: string;
};

function frameQueries(page: Page) {
  return page.evaluateHandle(({ report, runs }) => {
    const visible = (element: Element) => element.getClientRects().length > 0
      && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const find = (selector: string | undefined) => selector === undefined ? undefined
      : [...document.querySelectorAll(selector)].find(visible);
    const findTarget = (target: ElementTarget | undefined) => target === undefined ? undefined
      : [...document.querySelectorAll(target.selector)].find(element => (target.text === undefined || element.textContent?.trim() === target.text) && visible(element));
    const rect = (element: Element | undefined | null, origin?: DOMRect) => {
      const bounds = element?.getBoundingClientRect();
      if (bounds === undefined) return undefined;
      const { x, y, width, height } = bounds;
      return { x: x - (origin?.x ?? 0), y: y - (origin?.y ?? 0), width, height };
    };
    const analyticsBoxes = (link: Element | undefined) => {
      const origin = find(report)?.getBoundingClientRect();
      return { runs: rect(find(runs), origin), details: rect(link?.closest("tr"), origin), action: rect(link, origin) };
    };
    const sessionState = () => {
      const sessions = document.querySelector('.workspace-rail-icons');
      return sessions === null || !visible(sessions) ? undefined
        : sessions.querySelector('[aria-label="Sessions are loading"]') ? "Loading"
        : sessions.querySelector('[aria-label="Sessions are unavailable"]') ? "Unavailable" : "Ready";
    };
    const waitForPaint = () => new Promise<void>(resolve => {
      const finish = () => resolve();
      requestAnimationFrame(() => requestAnimationFrame(finish));
    });
    return { waitForPaint, visible, find, findTarget, rect, analyticsBoxes, sessionState };
  }, { report: REPORT, runs: RUNS_SECTION });
}

async function startFrames(page: Page, trigger: Awaited<ReturnType<Locator["elementHandle"]>> | null, event: string, scene: Scene) {
  return page.evaluateHandle(({ trigger, event, scene, skeleton, report, toolbar, openRuns, queries }) => {
    const { visible, find, findTarget, rect, analyticsBoxes, sessionState } = queries;
    let start: number | undefined;
    let animation = 0;
    let fixedElement = findTarget(scene.keep);
    const initialAnalytics = scene.analyticsPeriod === undefined ? undefined : analyticsBoxes(findTarget(openRuns));
    const analyticsState = (drillIn: Element | undefined) => ({
      period: find(`${toolbar} [data-analytics-period]`)?.textContent?.trim(),
      reading: findTarget({ selector: `${toolbar} [data-analytics-reading] > *` }) !== undefined,
      exportLocked: findTarget({ selector: `${report} button[aria-disabled="true"]`, text: "Export" }) !== undefined,
      drillInLocked: drillIn instanceof HTMLButtonElement && drillIn.disabled,
      bounds: analyticsBoxes(drillIn),
    });
    const sample = () => {
      const at = performance.now();
      const skeletons = [...document.querySelectorAll(skeleton)].filter(visible);
      const outside = skeletons.filter(element => scene.pendingRegion === undefined || !element.closest(scene.pendingRegion));
      const sessionText = sessionState();
      const currentFixedElement = findTarget(scene.keep);
      fixedElement ??= currentFixedElement;
      const drillIn = scene.analyticsPeriod === undefined ? undefined : findTarget(openRuns);
      return {
        at, skeletons: skeletons.length, outside: outside.length,
        outsideRegions: [...new Set(outside.map(element => element.closest('[data-loading-layout], section[aria-label], aside[aria-label]')?.getAttribute('aria-label') ?? 'unnamed'))],
        pendingBounds: rect(find(scene.bounds?.pending)), settledBounds: rect(find(scene.bounds?.settled)),
        kept: currentFixedElement !== undefined && currentFixedElement === fixedElement,
        focused: scene.focus !== undefined && document.activeElement?.matches(scene.focus) === true,
        sessionText,
        feedback: findTarget(scene.feedback) !== undefined,
        analytics: scene.analyticsPeriod === undefined ? undefined : analyticsState(drillIn),
      };
    };
    const frames: ReturnType<typeof sample>[] = [];
    const frame = () => { frames.push(sample()); animation = requestAnimationFrame(frame); };
    const startSampling = () => {
      start = performance.now();
      animation = requestAnimationFrame(frame);
    };
    (trigger ?? window).addEventListener(event, startSampling, { capture: true, once: true });
    return {
      async finish() {
        await queries.waitForPaint();
        cancelAnimationFrame(animation);
        return { start, frames, initialAnalytics, viewport: { width: innerWidth, height: innerHeight }, theme: document.documentElement.dataset.demoTheme };
      },
    };
  }, { trigger, event, scene, skeleton: SKELETON, queries: await frameQueries(page), report: REPORT, toolbar: REPORT_TOOLBAR, openRuns: OPEN_RUNS });
}

interface Measurement {
  act: () => Promise<unknown>;
  settled: () => Promise<unknown>;
  scene?: Scene;
  hold?: Hold;
  event?: string;
}

export async function measure(page: Page, trigger: Locator | null, options: Measurement) {
  const { act, settled, scene = {}, hold, event = trigger === null ? "popstate" : "click" } = options;
  await expect(page.locator(SKELETON).first()).toBeHidden();
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    const log: string[] = [];
    const note = (text: string) => { log.push(`[DEBUG-a4f2] ${(performance.timeOrigin + performance.now()).toFixed(1)} browser ${text}`); };
    Object.assign(window, { debugA4f2: log });
    window.addEventListener("keydown", () => note("keydown"), { capture: true });
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes("/events/v1")) return original(input, init);
      note(`request ${url.slice(url.indexOf("topics"))}`);
      const response = await original(input, init);
      note("headers");
      const reader = response.clone().body?.getReader();
      void (async () => {
        for (;;) {
          const chunk = await reader?.read();
          if (chunk === undefined || chunk.done) return;
          note(`chunk ${chunk.value.length} ${new TextDecoder().decode(chunk.value).slice(0, 90).replaceAll("\n", " ")}`);
        }
      })().catch(() => undefined);
      return response;
    };
  });
  const frames = await startFrames(page, trigger === null ? null : await trigger.elementHandle(), event, scene);
  let result: Result;
  const readTiming = () => hold?.evaluate(read => read.timing);
  let timing: Awaited<ReturnType<typeof readTiming>>;
  let actionEvidence: unknown;
  try {
    actionEvidence = await act();
    if (hold !== undefined && scene.feedback === undefined) {
      await expect.poll(() => hold.evaluate(read => read.timing.releasedAt), { timeout: 8_000 }).toBeDefined();
    }
    await settled();
  } finally {
    result = await stopFrames(frames);
    timing = await readTiming();
    await writeFile(test.info().outputPath("measurements.json"), JSON.stringify({ test: test.info().title, ...result, timing, actionEvidence }, null, 2));
    console.log(measurementLine(result, timing));
    if (test.info().title.startsWith("Run logs")) {
      const lines = await page.evaluate(() => (window as unknown as { debugA4f2: string[] }).debugA4f2);
      const frameTimes = result.frames.map(frame => `${Math.round(frame.at - (result.start ?? 0))}:${frame.skeletons}`).join(" ");
      console.log(`${lines.join("\n")}\n[DEBUG-a4f2] frames ${frameTimes}`);
    }
    if (test.info().title.startsWith("invalid-date") && result.viewport.width === 1024) throw new Error("[DEBUG-a4f2] keep this log");
  }

  const { start, frames: samples } = result;
  expect(result.theme).toBe("dark");
  expect(result.viewport).toEqual(page.viewportSize());
  expect(start, `browser received ${event}`).toBeDefined();
  if (start === undefined) throw new Error(`Missing ${event} timestamp`);
  expect(samples.length, "sampled browser frames").toBeGreaterThan(0);
  if (scene.pendingRegion === undefined) {
    expect.soft(samples.filter(frame => frame.skeletons > 0), "no skeleton frame").toHaveLength(0);
  } else {
    expect.soft(samples.filter(frame => frame.outside > 0), "skeletons stay inside the waiting region").toHaveLength(0);
  }
  if (scene.feedback !== undefined) {
    expect.soft(samples.find(frame => frame.feedback)?.at, "date feedback within one second").toBeLessThanOrEqual(start + 1_000);
    expect.soft(timing?.requestedAt, "no day stream opened for the refused date").toBeUndefined();
  } else if (hold !== undefined) {
    checkHold(result, scene, start, timing);
  }
  checkContinuity(samples, scene, start, timing);
}

function stopFrames(frames: Awaited<ReturnType<typeof startFrames>>) {
  return frames.evaluate(recorder => recorder.finish());
}

type Result = Awaited<ReturnType<typeof stopFrames>>;
type Timing = Awaited<ReturnType<Hold["jsonValue"]>>["timing"] | undefined;

function checkHold(result: Result, scene: Scene, start: number, timing: Timing) {
  const samples = result.frames;
  const firstSkeleton = samples.find(frame => frame.skeletons > 0);
  const { requestedAt, withheldAt, windowStartedAt, releasedAt } = timing ?? {};
  if (requestedAt === undefined || withheldAt === undefined || windowStartedAt === undefined || releasedAt === undefined) {
    throw new Error("Missing timestamps for the matched read, hold window or release");
  }
  expect.soft(releasedAt - windowStartedAt, "minimum hold window").toBeGreaterThanOrEqual(SKELETON_READ_HOLD_MS);
  const pendingAt = start;
  const pendingFrames = samples.filter(frame => frame.at >= pendingAt && frame.at < releasedAt);
  expect.soft(pendingFrames.length, "sampled during the hold").toBeGreaterThan(0);
  const checkAppearance = (firstAt: number | undefined, indicator: string) => {
    expect.soft(firstAt, `${indicator} at least 300 ms into the pending state`).toBeGreaterThanOrEqual(pendingAt + 300);
    expect.soft(firstAt, `${indicator} by 500 ms on the CI runner`).toBeLessThanOrEqual(pendingAt + 500);
    expect.soft(firstAt, `${indicator} before release`).toBeLessThan(releasedAt);
  };
  if (scene.pendingRegion !== undefined) checkAppearance(firstSkeleton?.at, "first skeleton");
  if (scene.bounds !== undefined) checkRegionBounds(samples, releasedAt);
  if (scene.analyticsPeriod !== undefined) {
    checkAppearance(samples.find(frame => frame.analytics?.reading)?.at, "Spinner beside the date");
    expect.soft(pendingFrames.filter(frame => frame.analytics?.period !== scene.analyticsPeriod), "prior report keeps its own period").toHaveLength(0);
    expect.soft(pendingFrames.filter(frame => !frame.analytics?.exportLocked || !frame.analytics.drillInLocked),
      "Export and Open runs stay locked during the read").toHaveLength(0);
    checkAnalyticsBounds(result, pendingFrames);
    expect.soft(samples.at(-1)?.analytics?.reading, "Spinner clears on settlement").toBe(false);
  }
}

function checkRegionBounds(samples: Result["frames"], releasedAt: number) {
  const pending = samples.findLast(frame => frame.skeletons > 0 && frame.at < releasedAt)?.pendingBounds;
  const loaded = samples.at(-1)?.settledBounds;
  expect.soft(pending, "pending region bounds").toBeDefined();
  expect.soft(loaded, "settled region bounds").toBeDefined();
  if (pending !== undefined && loaded !== undefined) {
    for (const key of ["x", "y", "width", "height"] as const) {
      expect.soft(Math.abs(pending[key] - loaded[key]), `region ${key} within one CSS pixel`).toBeLessThanOrEqual(1);
    }
  }
}

function checkAnalyticsBounds(result: Result, pendingFrames: Result["frames"]) {
  for (const part of ["runs", "details", "action"] as const) {
    const before = result.initialAnalytics?.[part];
    expect.soft(before, `settled Analytics ${part} bounds`).toBeDefined();
    if (before === undefined) continue;
    for (const key of ["x", "y", "width", "height"] as const) {
      expect.soft(pendingFrames.filter(frame => Math.abs((frame.analytics?.bounds[part]?.[key] ?? Infinity) - before[key]) > 1),
        `held Analytics ${part} ${key} within one CSS pixel`).toHaveLength(0);
    }
  }
}

function checkContinuity(samples: Result["frames"], scene: Scene, start: number, timing: Timing) {
  if (scene.keep !== undefined) {
    const firstKept = samples.find(frame => frame.kept);
    expect.soft(samples.some(frame => frame.kept && frame.at < (timing?.releasedAt ?? Infinity)), "fixed element mounted before settlement").toBe(true);
    expect.soft(samples.filter(frame => frame.at >= (firstKept?.at ?? start) && !frame.kept),
      "fixed frame stayed mounted through settlement").toHaveLength(0);
  }
  if (scene.focus !== undefined) {
    const firstFocused = samples.find(frame => frame.focused);
    expect.soft(firstFocused?.at, "focus was set while the read was pending").toBeLessThan(timing?.releasedAt ?? start);
    expect.soft(samples.filter(frame => frame.at >= (firstFocused?.at ?? start) && !frame.focused), "focus stayed through settlement").toHaveLength(0);
  }
  if (scene.checkSessionBar) {
    expect.soft(samples.every(frame => frame.sessionText !== undefined && frame.sessionText !== "Loading"
      && (scene.feedback !== undefined || frame.sessionText !== "Unavailable")), "Sessions bar stays settled").toBe(true);
  }
  expect.soft(samples.at(-1)?.skeletons, "no skeleton left after settlement").toBe(0);
}

type Box = { width: number; height: number } | undefined;
function measurementLine(result: { start?: number; viewport: { width: number; height: number }; frames: readonly { at: number; skeletons: number; feedback: boolean; pendingBounds?: Box; settledBounds?: Box }[] },
  timing: { releasedAt?: number } | undefined) {
  const { start = 0, frames } = result;
  const pendingAt = start;
  const skeletons = frames.filter(frame => frame.skeletons > 0);
  const ms = (at: number | undefined, from: number) => at === undefined ? "none" : `+${Math.round(at - from)}ms`;
  const size = (box: Box) => box === undefined ? "-" : `${Math.round(box.width)}x${box.height}`;
  return [`SKELETON ${result.viewport.width}x${result.viewport.height}`, test.info().title,
    `skeletonFrames=${skeletons.length}/${frames.length}`, `firstSkeleton=${ms(skeletons[0]?.at, pendingAt)}`,
    `hold=${timing?.releasedAt === undefined ? "none" : `${Math.round(timing.releasedAt - pendingAt)}ms`}`,
    `pending=${size(skeletons.at(-1)?.pendingBounds)}`, `settled=${size(frames.at(-1)?.settledBounds)}`,
    `feedback=${ms(frames.find(frame => frame.feedback)?.at, start)}`].join(" | ");
}
