// @vitest-environment jsdom

import assert from "node:assert/strict";
import { describe,it,vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServedClock, deriveServedNow, ServedClockContext, useServedView } from "../../../src/dashboard/state/served-clock.js";
import { runTiming } from "../../../src/dashboard/surfaces/shared/status/format.js";
import { isTerminalQueueStatus } from "../../../src/models/dashboard/projection.js";

const BOOTSTRAP_INSTANT = "2026-08-20T15:03:32.000Z";
const RUN_STARTED = "2026-08-20T15:12:17.000Z";

const parkedRow = {
  status: "awaiting-approval",
  startedAt: RUN_STARTED,
  endedAt: { state: "absent", reason: "run is awaiting-approval and has not ended" },
} as const;

describe("the served clock", () => {
  it("is EXACTLY the served instant when no monotonic time has passed", () => {
    assert.equal(deriveServedNow(BOOTSTRAP_INSTANT, 0), "2026-08-20T15:03:32.000Z");
  });

  it("advances by the monotonic time since that instant arrived, never by a browser wall clock", () => {
    assert.equal(deriveServedNow(BOOTSTRAP_INSTANT, 1_000), "2026-08-20T15:03:33.000Z");
    assert.equal(deriveServedNow(BOOTSTRAP_INSTANT, 703_000), "2026-08-20T15:15:15.000Z");
  });

  it("refuses a monotonic interval that ran backwards rather than reporting a plausible instant", () => {
    assert.throws(() => deriveServedNow(BOOTSTRAP_INSTANT, -1), /may not run backwards/);
    assert.throws(() => deriveServedNow(BOOTSTRAP_INSTANT, Number.NaN), /monotonic interval/);
  });

  it("refuses a served instant it cannot parse", () => {
    assert.throws(() => deriveServedNow("shortly after lunch", 0), /not an ISO instant/);
  });


  it("makes a run that started AFTER page load report its real age instead of 0s", () => {
    const frozen = runTiming(parkedRow, deriveServedNow(BOOTSTRAP_INSTANT, 0), isTerminalQueueStatus);
    const ticking = runTiming(parkedRow, deriveServedNow(BOOTSTRAP_INSTANT, 703_000), isTerminalQueueStatus);
    assert.deepEqual(ticking, { text: "2m 58s" });

    assert.deepEqual(frozen, { text: "-8m 45s" });
  });

  it("keeps a settled row's duration untouched as the clock ticks", () => {
    const settled = {
      status: "done",
      startedAt: RUN_STARTED,
      endedAt: { state: "present", value: "2026-08-20T15:20:37.000Z" },
    } as const;
    const early = runTiming(settled, deriveServedNow(BOOTSTRAP_INSTANT, 0), isTerminalQueueStatus);
    const late = runTiming(settled, deriveServedNow(BOOTSTRAP_INSTANT, 3_600_000), isTerminalQueueStatus);
    assert.deepEqual(early, { text: "8m 20s" });
    assert.deepEqual(late, early);
  });
});


it("starts a clock for a new served instant at that instant and ticks subscribers from it", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  let monotonic = 10;
  const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const seen: string[] = [];
  function Probe() { seen.push(useServedView(BOOTSTRAP_INSTANT, now => now)); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    monotonic = 5000;
    const next = "2026-08-21T15:00:00.000Z";
    await act(async () => root.render(createElement(ServedClockContext.Provider, { value: createServedClock(next) }, createElement(Probe))));
    assert.equal(seen.at(-1), next);
    monotonic += 1000;
    await act(async () => { vi.advanceTimersByTime(1000); });
    assert.equal(seen.at(-1), "2026-08-21T15:00:01.000Z");
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); performanceNow.mockRestore(); }
});

it("shows the frozen instant when no clock is mounted", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const seen: string[] = [];
  function Probe() { seen.push(useServedView(BOOTSTRAP_INSTANT, now => now)); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.ok(seen.length > 0 && seen.every(value => value === BOOTSTRAP_INSTANT));
  } finally { await act(async () => root.unmount()); }
});

it("stops while hidden and ticks immediately and every second on return", () => {
  let monotonic = 0;
  let visibility: DocumentVisibilityState = "visible";
  const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const visible = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const seen: string[] = [];
  const show = (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const pass = (ms: number) => {
    monotonic += ms;
    vi.advanceTimersByTime(ms);
  };
  try {
    const clock = createServedClock(BOOTSTRAP_INSTANT);
    const stop = clock.subscribe(() => { seen.push(clock.current()); });
    show("hidden");
    window.dispatchEvent(new Event("focus"));
    assert.equal(vi.getTimerCount(), 0);
    pass(59_000);
    assert.deepEqual(seen, []);
    pass(1_000);
    assert.deepEqual(seen, []);
    pass(5_000);
    show("visible");
    assert.deepEqual(seen, ["2026-08-20T15:04:37.000Z"]);
    pass(1_000);
    assert.equal(seen.at(-1), "2026-08-20T15:04:38.000Z");
    stop();
    seen.length = 0;
    show("visible");
    pass(120_000);
    assert.deepEqual(seen, []);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
    visible.mockRestore();
    performanceNow.mockRestore();
  }
});

function sleepingLaptop(readInstant: () => Promise<string>) {
  const time = { monotonic: 0, wall: Date.parse(BOOTSTRAP_INSTANT) };
  vi.spyOn(performance, "now").mockImplementation(() => time.monotonic);
  vi.spyOn(Date, "now").mockImplementation(() => time.wall);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const clock = createServedClock(BOOTSTRAP_INSTANT, 1000, readInstant);
  const stop = clock.subscribe(() => undefined);
  return {
    clock,
    stop,
    awake: (ms: number) => {
      time.monotonic += ms;
      time.wall += ms;
      return vi.advanceTimersByTimeAsync(ms);
    },
    sleep: (ms: number) => { time.wall += ms; },
    focus: async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    },
    show: async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    },
    end: () => {
      stop();
      vi.useRealTimers();
      vi.restoreAllMocks();
    },
  };
}

it("reads the server instant once after the laptop slept, and not on an ordinary return", async () => {
  const read = vi.fn(async () => "2026-08-20T23:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    await laptop.awake(60_000);
    await laptop.show();
    assert.equal(read.mock.calls.length, 0);
    laptop.sleep(8 * 3_600_000);
    await laptop.show();
    assert.equal(laptop.clock.now(), "2026-08-20T23:03:33.000Z");
    assert.equal(laptop.clock.current(), "2026-08-20T23:03:33.000Z");
    await laptop.awake(2000);
    assert.equal(laptop.clock.current(), "2026-08-20T23:03:35.000Z");
    assert.equal(read.mock.calls.length, 1);
  } finally { laptop.end(); }
});

it("shows the previous day after sleep across midnight until the server answers", async () => {
  const reply = Promise.withResolvers<string>();
  const read = vi.fn(() => reply.promise);
  const laptop = sleepingLaptop(read);
  try {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await laptop.show();
    laptop.sleep(17 * 3_600_000);
    visibility.mockReturnValue("visible");
    await laptop.show();
    assert.equal(laptop.clock.checking(), "pending");
    assert.equal(laptop.clock.current(), BOOTSTRAP_INSTANT);
    await laptop.awake(1000);
    assert.equal(laptop.clock.current(), "2026-08-20T15:03:33.000Z");
    assert.equal(read.mock.calls.length, 1);
    reply.resolve("2026-08-21T08:03:32.000Z");
    await laptop.awake(0);
    assert.equal(laptop.clock.checking(), "idle");
    assert.equal(laptop.clock.current(), "2026-08-21T08:03:33.000Z");
  } finally { laptop.end(); }
});

it("publishes the pending date check on wake and clears it on a failed read", async () => {
  const reply = Promise.withResolvers<string>();
  const laptop = sleepingLaptop(() => reply.promise);
  const seen: string[] = [];
  const stop = laptop.clock.subscribe(() => seen.push(laptop.clock.checking()));
  try {
    laptop.sleep(17 * 3_600_000);
    await laptop.focus();
    assert.deepEqual(seen, ["pending"]);
    reply.reject(new Error("offline"));
    await laptop.awake(0);
    assert.deepEqual(seen, ["pending", "failed"]);
  } finally {
    stop();
    laptop.end();
  }
});

it("notices the sleep on the next tick when the window stayed visible", async () => {
  const read = vi.fn(async () => "2026-08-20T23:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    laptop.sleep(8 * 3_600_000);
    await laptop.awake(1000);
    assert.equal(laptop.clock.current(), "2026-08-20T23:03:33.000Z");
    assert.equal(read.mock.calls.length, 1);
  } finally { laptop.end(); }
});

it("keeps the old instant after a failed read and tries again only when the window becomes visible", async () => {
  const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("2026-08-20T23:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    laptop.sleep(8 * 3_600_000);
    await laptop.awake(10_000);
    assert.equal(laptop.clock.current(), "2026-08-20T15:03:42.000Z");
    assert.equal(read.mock.calls.length, 1);
    await laptop.show();
    assert.equal(laptop.clock.current(), "2026-08-20T23:03:33.000Z");
    assert.equal(read.mock.calls.length, 2);
  } finally { laptop.end(); }
});

it("tries a failed read again when a window that stayed visible gets the focus", async () => {
  const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("2026-08-20T23:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    laptop.sleep(8 * 3_600_000);
    await laptop.awake(10_000);
    assert.equal(read.mock.calls.length, 1);
    await laptop.focus();
    assert.equal(laptop.clock.current(), "2026-08-20T23:03:33.000Z");
    await laptop.focus();
    assert.equal(read.mock.calls.length, 2);
  } finally { laptop.end(); }
});

it("reads once more when the laptop slept again during the read", async () => {
  const first = Promise.withResolvers<string>();
  const read = vi.fn<() => Promise<string>>().mockReturnValueOnce(first.promise).mockResolvedValue("2026-08-21T07:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    laptop.sleep(8 * 3_600_000);
    await laptop.awake(1000);
    laptop.sleep(8 * 3_600_000);
    first.resolve("2026-08-20T23:03:33.000Z");
    await laptop.awake(0);
    assert.equal(laptop.clock.current(), "2026-08-21T07:03:33.000Z");
    assert.equal(read.mock.calls.length, 2);
  } finally { laptop.end(); }
});

it("reads the server instant when the wall time was set back", async () => {
  const read = vi.fn(async () => "2026-08-20T15:03:33.000Z");
  const laptop = sleepingLaptop(read);
  try {
    laptop.sleep(-3_600_000);
    await laptop.awake(1000);
    assert.equal(read.mock.calls.length, 1);
    await laptop.awake(10_000);
    assert.equal(read.mock.calls.length, 1);
  } finally { laptop.end(); }
});

it("keeps a hidden wake failure until one visible retry despite repeated live signals", async () => {
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const read = vi.fn(() => second.promise).mockReturnValueOnce(first.promise);
  const laptop = sleepingLaptop(read);
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const live = laptop.clock.retry;
  const seen: string[] = [];
  const unsubscribe = laptop.clock.subscribe(() => seen.push(laptop.clock.checking()));
  try {
    assert.equal(laptop.clock.checking(), "idle");
    laptop.sleep(10_000);
    await laptop.focus();
    visibility.mockReturnValue("hidden");
    await laptop.show();
    live();
    first.reject(new Error("offline"));
    await laptop.awake(0);
    assert.equal(laptop.clock.checking(), "failed");
    live();
    live();
    await laptop.focus();
    assert.equal(read.mock.calls.length, 1);
    assert.equal(laptop.clock.checking(), "failed");
    assert.deepEqual(seen, ["pending"]);
    visibility.mockReturnValue("visible");
    await laptop.show();
    assert.equal(read.mock.calls.length, 2);
    live();
    await laptop.focus();
    assert.equal(read.mock.calls.length, 2);
    assert.equal(laptop.clock.checking(), "pending");
    visibility.mockReturnValue("hidden");
    await laptop.show();
    second.resolve("2026-08-20T15:03:42.000Z");
    await laptop.awake(0);
    assert.equal(laptop.clock.checking(), "idle");
    assert.equal(laptop.clock.current(), BOOTSTRAP_INSTANT);
    visibility.mockReturnValue("visible");
    await laptop.show();
    assert.equal(laptop.clock.current(), "2026-08-20T15:03:42.000Z");
    assert.equal(read.mock.calls.length, 2);
  } finally {
    unsubscribe();
    laptop.end();
  }
});

it("ignores a retained retry after the last clock listener leaves", async () => {
  const read = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("offline"));
  const laptop = sleepingLaptop(read);
  const retry = laptop.clock.retry;
  try {
    laptop.sleep(10_000);
    await laptop.focus();
    assert.equal(laptop.clock.checking(), "failed");
    retry();
    assert.equal(read.mock.calls.length, 2);
    await laptop.awake(0);
    assert.equal(laptop.clock.checking(), "failed");
    laptop.stop();
    retry();
    await laptop.focus();
    await laptop.show();
    assert.equal(read.mock.calls.length, 2);
    assert.equal(vi.getTimerCount(), 0);
  } finally { laptop.end(); }
});
