// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { ServedClockContext, type ServedClock } from "../../../src/dashboard/state/served-clock.js";
import { STREAM_DOWN_NOTICE_DELAY_MS, STREAM_RECONNECTED_NOTICE_MS, useStreamNotice } from "../../../src/dashboard/state/stream-notice.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const ORIGIN_MS = Date.parse("2026-12-10T10:00:00.000Z");
let mounted: Root | undefined;
let seen = "";
let nowMs = ORIGIN_MS;
const listeners = new Set<() => void>();
const clock: ServedClock = {
  now: () => new Date(nowMs).toISOString(),
  current: () => new Date(nowMs).toISOString(),
  subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};

function Probe({ down }: { down: boolean }): ReactElement | null {
  seen = useStreamNotice(down, clock.now());
  return null;
}
async function render(down: boolean) {
  mounted ??= createRoot(document.createElement("div"));
  await act(async () => mounted?.render(createElement(ServedClockContext.Provider, { value: clock }, createElement(Probe, { down }))));
}
async function advance(ms: number) {
  nowMs += ms;
  await act(async () => { for (const listener of listeners) listener(); });
}

afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined; seen = ""; nowMs = ORIGIN_MS; listeners.clear();
});

describe("useStreamNotice", () => {
  it("shows nothing for a drop shorter than the delay", async () => {
    await render(true);
    await advance(STREAM_DOWN_NOTICE_DELAY_MS - 1);
    assert.equal(seen, "none");
    await render(false);
    assert.equal(seen, "none");
    await advance(STREAM_RECONNECTED_NOTICE_MS);
    assert.equal(seen, "none");
  });

  it("raises the notice after the delay and clears it with a short Reconnected", async () => {
    await render(true);
    await advance(STREAM_DOWN_NOTICE_DELAY_MS);
    assert.equal(seen, "down");
    await render(false);
    assert.equal(seen, "reconnected");
    await advance(STREAM_RECONNECTED_NOTICE_MS);
    assert.equal(seen, "none");
  });
});
