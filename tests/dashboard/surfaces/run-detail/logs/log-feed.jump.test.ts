// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DecisionAnswerWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { LogFeed } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RUN_DECISIONS } from "../../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

const list = vi.hoisted(() => ({ heightChanged: undefined as ((height: number) => void) | undefined, initialIndex: undefined as number | undefined }));
vi.mock("react-virtuoso", () => ({ Virtuoso: (props: { totalListHeightChanged?: (height: number) => void; initialTopMostItemIndex?: number }) => {
  list.heightChanged = props.totalListHeightChanged;
  list.initialIndex = props.initialTopMostItemIndex;
  return null;
} }));
afterEach(() => vi.unstubAllGlobals());

it("opens a long log at its pending decision, behind explicit destinations and ahead of later records", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const review = RUN_DECISIONS["review-before-write"];
  const steps: LogStep[] = Array.from({ length: 205 }, (_, index) => ({ id: String(index), title: "Read", time: "09:00", entries: [] }));
  const decision = (index: number, value: typeof review) => {
    steps[index] = { ...steps[index], entries: [{ kind: "decision", id: String(index), time: "09:00", decision: value }] };
  };
  decision(201, review);
  const answered = DecisionAnswerWireSchema.parse({ optionId: "approve-write", label: "File the termination", at: "2026-09-26T09:00:00.000Z", actor: { kind: "person", name: "Alex" } });
  decision(202, { ...review, answered });
  decision(203, RUN_DECISIONS.refused);
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(LogFeed, { steps })));
    expect(list.initialIndex).toBe(201);
    decision(204, review);
    await act(async () => root.render(createElement(LogFeed, { steps: [...steps] })));
    expect(list.initialIndex).toBe(201);
    await act(async () => root.render(createElement(LogFeed, { key: "link", steps, initialStepId: "8" })));
    expect(list.initialIndex).toBe(8);
  } finally { await act(async () => root.unmount()); }
});

it("offers Jump to latest once a windowed log has its height, before any scroll", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const steps: readonly LogStep[] = Array.from({ length: 201 }, (_, index) => ({ id: `step-${index}`, title: "Read", time: "09:00:00", entries: [{ kind: "note" as const, id: `note-${index}`, time: "09:00:00", message: "Read." }] }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(LogFeed, { steps })));
  const jumpButton = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Jump to latest");
  expect(jumpButton()).toBeUndefined();
  const scroller = host.querySelector('[role="region"]')!;
  Object.defineProperty(scroller, "scrollHeight", { value: 5000 });
  Object.defineProperty(scroller, "clientHeight", { value: 500 });
  await act(async () => list.heightChanged?.(5000));
  expect(jumpButton()).toBeDefined();
  await act(async () => root.unmount()); host.remove();
});
