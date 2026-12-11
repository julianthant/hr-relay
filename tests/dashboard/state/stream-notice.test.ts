// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { STREAM_DOWN_NOTICE_DELAY_MS, STREAM_RECONNECTED_NOTICE_MS, useStreamNotice } from "../../../src/dashboard/state/stream-notice.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let mounted: Root | undefined;
let seen = "";
function Probe({ down }: { down: boolean }): ReactElement | null {
  seen = useStreamNotice(down);
  return null;
}
async function render(down: boolean) {
  mounted ??= createRoot(document.createElement("div"));
  await act(async () => mounted?.render(createElement(Probe, { down })));
}
async function advance(ms: number) { await act(async () => { vi.advanceTimersByTime(ms); }); }

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined; seen = "";
  vi.useRealTimers();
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
