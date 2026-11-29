// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogTimeline } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js";
import type { LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";

const stages: readonly LogTimelineStage[] = [
  { id: "a", stepId: "a", label: "Read hire data", state: "active", time: "09:10:00", substeps: [
    { id: "a1", label: "Open CRM", state: "completed", durationLabel: "2s" },
    { id: "a2", label: "Find the record", state: "active" },
    { id: "a3", label: "Copy fields", state: "pending" }] },
  { id: "b", stepId: "b", label: "Write record", state: "pending", substeps: [] },
];
let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, { delayDuration: 0, children: createElement(LogTimeline, { stages, onJump: () => undefined }) })));
}
const focus = (label: RegExp) => act(async () => { (Array.from(document.querySelectorAll<HTMLElement>("nav button")).find(b => label.test(b.getAttribute("aria-label") ?? "")))?.focus(); });

describe("Logs timeline hover card", () => {
  it("lists a focused step's substeps with their durations", async () => {
    await mount();
    await focus(/Read hire data/u);
    const card = document.querySelector(".log-step-card");
    assert.ok(card !== null, "focus opens the card");
    const rows = Array.from(card.querySelectorAll("li")).map(li => li.textContent);
    assert.deepEqual(rows, ["Open CRM2s", "Find the record", "Copy fields"]);
  });

  it("shows a pending step's name and state only", async () => {
    await mount();
    await focus(/Write record/u);
    const card = document.querySelector(".log-step-card");
    assert.ok(card !== null);
    assert.equal(card.querySelectorAll("li").length, 0);
    assert.match(card.textContent ?? "", /Write record/u);
  });
});
