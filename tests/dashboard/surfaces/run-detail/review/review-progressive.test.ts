// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { useProgressiveCount } from "../../../../../src/dashboard/surfaces/run-detail/review/review-progressive.js";

async function mount(total: number, required: number): Promise<{ counts: number[]; unmount: () => Promise<void> }> {
  const counts: number[] = [];
  const Probe = () => { counts.push(useProgressiveCount(total, required)); return null; };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  return { counts, unmount: () => act(async () => root.unmount()) };
}

it("shows a first chunk of cards, then the rest in later turns", async () => {
  vi.useFakeTimers();
  const { counts, unmount } = await mount(10, 0);
  assert.equal(counts[0], 4);
  await act(async () => { await vi.runAllTimersAsync(); });
  assert.equal(counts.at(-1), 10);
  await unmount();
  vi.useRealTimers();
});

it("includes the focused card in the first chunk", async () => {
  const { counts, unmount } = await mount(10, 7);
  assert.equal(counts[0], 8);
  await unmount();
});
