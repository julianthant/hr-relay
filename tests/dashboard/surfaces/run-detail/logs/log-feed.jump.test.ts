// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DecisionAnswerWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { LogFeed, type LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { INTERRUPTED_STEPS, RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

const list = vi.hoisted(() => ({
  heightChanged: undefined as ((height: number) => void) | undefined,
  scrollToIndex: vi.fn(),
  initialIndex: undefined as number | undefined,
  initialTop: undefined as number | undefined,
}));
vi.mock("react-virtuoso", () => ({ Virtuoso: (props: {
  totalListHeightChanged?: (height: number) => void;
  initialTopMostItemIndex?: number;
  initialScrollTop?: number;
  ref?: React.Ref<{ scrollToIndex: typeof list.scrollToIndex }>;
}) => {
  useImperativeHandle(props.ref, () => ({ scrollToIndex: list.scrollToIndex }));
  list.heightChanged = props.totalListHeightChanged;
  list.initialIndex = props.initialTopMostItemIndex;
  list.initialTop = props.initialScrollTop;
  return null;
} }));
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  list.scrollToIndex.mockClear();
});

it("opens a long log at its pending decision, behind explicit destinations and ahead of later records", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const review = RUN_DECISIONS["review-before-write"];
  const steps: LogStep[] = Array.from({ length: 205 }, (_, index) => ({ id: String(index), title: "Read", time: "09:00", entries: [] }));
  const decision = (index: number, value: typeof review) => {
    steps[index] = { ...steps[index], entries: [{ kind: "decision", id: String(index), time: "09:00", decision: value }] };
  };
  steps.push(INTERRUPTED_STEPS.at(-1)!);
  const answered = DecisionAnswerWireSchema.parse({ optionId: "approve-write", label: "File the termination", at: "2026-09-26T09:00:00.000Z", actor: { kind: "person", name: "Alex" } });
  decision(202, { ...review, answered });
  decision(203, RUN_DECISIONS.refused);
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(LogFeed, { steps })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).toHaveBeenLastCalledWith({ index: 205, align: "start" });
    list.scrollToIndex.mockClear();
    decision(201, review);
    await act(async () => root.render(createElement(LogFeed, { key: "pending", steps: [...steps] })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).toHaveBeenLastCalledWith({ index: 201, align: "start" });
    decision(204, review);
    await act(async () => root.render(createElement(LogFeed, { key: "pending", steps: [...steps] })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(LogFeed, { key: "link", steps, initialStepId: "8" })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).toHaveBeenLastCalledWith({ index: 8, align: "start" });
  } finally { await act(async () => root.unmount()); }
});

function findJumpButton(host: HTMLElement) {
  return [...host.querySelectorAll("button")].find(button => button.textContent === "Jump to latest");
}

it("offers Jump to latest once a windowed log has its height, before any scroll", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const observe = vi.spyOn(ResizeObserver.prototype, "observe");
  const disconnect = vi.spyOn(ResizeObserver.prototype, "disconnect");
  const steps: readonly LogStep[] = Array.from({ length: 201 }, (_, index) => ({ id: `step-${index}`, title: "Read", time: "09:00:00", entries: [{ kind: "note" as const, id: `note-${index}`, time: "09:00:00", message: "Read." }] }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(LogFeed, { steps })));
    const jumpButton = () => findJumpButton(host);
    expect(jumpButton()).toBeUndefined();
    const scroller = host.querySelector('[role="region"]')!;
    assert.ok(observe.mock.calls[0]?.[0] === scroller);
    Object.defineProperty(scroller, "scrollHeight", { value: 5000 });
    Object.defineProperty(scroller, "clientHeight", { value: 500 });
    await act(async () => list.heightChanged?.(5000));
    expect(jumpButton()).toBeDefined();
    expect(disconnect).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
  expect(observe).toHaveBeenCalledTimes(1);
  expect(disconnect).toHaveBeenCalledTimes(1);
  assert.ok(disconnect.mock.contexts[0] === observe.mock.contexts[0]);
});

function pendingSteps(length: number): LogStep[] {
  return Array.from({ length }, (_, index) => ({ id: String(index), title: "Read", time: "09:00", entries: index === 150
    ? [{ kind: "decision", id: "review", time: "09:00", decision: RUN_DECISIONS["review-before-write"] }]
    : [] }));
}

it("reveals the first fresh decision after showing retained logs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const steps = pendingSteps(205);
  const stale = steps.map(step => ({ ...step, entries: [] }));
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(LogFeed, { steps: stale, openingReady: false })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(LogFeed, { steps, openingReady: true })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 150, align: "start" });
  } finally { await act(async () => root.unmount()); }
});

it("does not reapply a decision anchor when the log grows or search closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  let tools: LogTools | undefined;
  const navigation = (_jump: unknown, next: LogTools) => {
    tools = next;
    return null;
  };
  try {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.tagName === "SECTION" ? 150 : 0, 100, 100);
    });
    await act(async () => root.render(createElement(LogFeed, { steps: pendingSteps(200), navigation })));
    const region = host.querySelector<HTMLElement>('[role="region"]')!;
    expect(region.scrollTop).toBe(150);
    Object.defineProperty(region, "clientHeight", { value: 500 });
    Object.defineProperty(region, "scrollHeight", { value: 650, configurable: true });
    await act(async () => region.dispatchEvent(new Event("scroll")));
    assert.ok(findJumpButton(host) === undefined);
    await act(async () => {
      region.scrollTop = 50;
      region.dispatchEvent(new Event("scroll"));
    });
    assert.ok(findJumpButton(host) !== undefined);
    Object.defineProperty(region, "scrollHeight", { value: 5000 });
    await act(async () => root.render(createElement(LogFeed, { steps: pendingSteps(201), navigation })));
    expect(list.initialIndex).toBeUndefined();
    expect(list.initialTop).toBe(50);
    await act(async () => list.heightChanged?.(5000));
    assert.ok(host.querySelector('[role="region"]') === region);
    expect(region.scrollTop).toBe(50);
    assert.ok(findJumpButton(host) !== undefined);
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    await act(async () => tools?.setQuery("Read"));
    await act(async () => tools?.setQuery(""));
    expect(list.initialIndex).toBeUndefined();
    await act(async () => list.heightChanged?.(5000));
    expect(list.scrollToIndex).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it.each(["scroll", "search"] as const)("keeps the operator's %s of retained logs when the fresh decision arrives", async interaction => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const steps = pendingSteps(205);
  const stale = steps.map(step => ({ ...step, entries: [] }));
  const host = document.createElement("div");
  const root = createRoot(host);
  let tools: LogTools | undefined;
  const navigation = (_jump: unknown, next: LogTools) => {
    tools = next;
    return null;
  };
  try {
    await act(async () => root.render(createElement(LogFeed, { steps: stale, openingReady: false, navigation })));
    if (interaction === "scroll") {
      const region = host.querySelector<HTMLElement>('[role="region"]')!;
      await act(async () => {
        region.scrollTop = 50;
        region.dispatchEvent(new Event("scroll"));
      });
    } else {
      await act(async () => tools?.setQuery("Read"));
      await act(async () => tools?.setQuery(""));
    }
    await act(async () => root.render(createElement(LogFeed, { steps, openingReady: true, navigation })));
    await act(async () => list.heightChanged?.(5000));
    expect(list.initialIndex).toBeUndefined();
    expect(list.scrollToIndex).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it.each([[false, 150], [true, 50]] as const)("brings the log back after a placeholder at the reading place, scrolled %s", async (scrolled, top) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const steps = pendingSteps(200);
  const region = () => host.querySelector<HTMLElement>('[role="region"]');
  try {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.tagName === "SECTION" ? 150 - (this.closest<HTMLElement>('[role="region"]')?.scrollTop ?? 0) : 0, 100, 100);
    });
    await act(async () => root.render(createElement(LogFeed, { steps })));
    const first = region();
    expect(first?.scrollTop).toBe(150);
    if (scrolled) await act(async () => {
      first!.scrollTop = 50;
      first!.dispatchEvent(new Event("scroll"));
    });
    await act(async () => root.render(createElement(LogFeed, { steps: [], area: { placeholder: createElement("p", null, "Loading logs") } })));
    assert.ok(region() === null);
    await act(async () => root.render(createElement(LogFeed, { steps })));
    assert.ok(region() !== first);
    expect(region()?.scrollTop).toBe(top);
  } finally { await act(async () => root.unmount()); }
});
