// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogTimeline } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js";
import type { LogTimelineStage, LogTimelineState } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";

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

async function mount(items = stages) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogTimeline, { stages: items, onJump: () => undefined }))));
}
const focus = (label: RegExp) => act(async () => { (Array.from(document.querySelectorAll<HTMLElement>("nav button")).find(b => label.test(b.getAttribute("aria-label") ?? "")))?.focus(); });

describe("Logs timeline hover card", () => {
  it("distinguishes the two identity stages and keeps the full name on focus", async () => {
    await mount([{ ...stages[0], label: "Identity check" }, { ...stages[1], label: "Identity approval" }]);
    assert.deepEqual(Array.from(document.querySelectorAll("nav [data-one-line]"), node => node.textContent), ["Check", "Approve"]);
    await focus(/Identity approval/u);
    assert.equal(document.querySelector(".log-step-card-title")?.textContent, "Identity approval");
  });

  it("names reached stages by their visible action and keeps the full title", async () => {
    await mount(["Identity approval", "Kuali finalization", "Pending terminations"].map(label => ({
      id: label, label, stepId: label, state: "completed", substeps: [],
    })));
    const buttons = Array.from(document.querySelectorAll("nav button"));
    assert.deepEqual(buttons.map(button => button.querySelector("[data-one-line]")?.textContent), ["Approve", "Finalize", "Terminations"]);
    assert.match(buttons[0].ariaLabel ?? "", /^Approve · Identity approval · /u);
    assert.match(buttons[1].ariaLabel ?? "", /^Finalize · Kuali finalization · /u);
    assert.match(buttons[2].ariaLabel ?? "", /Pending terminations · /u);
  });

  it("identifies the current step and names every bar in a crowded strip", async () => {
    await mount(Array.from({ length: 8 }, (_, index) => index === 4
      ? { ...stages[0], label: "Pending terminations" }
      : { ...stages[1], id: String(index), label: `Review record ${index}` }));
    const current = document.querySelectorAll('nav [aria-current="step"]');
    assert.equal(current.length, 1);
    assert.equal(current[0].ariaLabel, "Pending terminations · In progress · 09:10:00");
    assert.equal(document.querySelectorAll('nav button[aria-label$=" · Upcoming"]').length, 7);
    await focus(/Pending terminations/u);
    assert.equal(document.querySelector(".log-step-card-title")?.textContent, "Pending terminations");
  });

  it("makes the parked step current after failed and waiting steps that keep their outcomes", async () => {
    await mount([
      { id: "a", stepId: "a", label: "Read hire data", state: "failed", substeps: [] },
      { id: "b", stepId: "b", label: "Review record", state: "waiting", substeps: [] },
      { id: "c", stepId: "c", label: "Write record", state: "parked", substeps: [] },
    ]);
    const buttons = Array.from(document.querySelectorAll("nav button"));
    assert.deepEqual(buttons.map(button => button.getAttribute("aria-label")), ["Read hire data · Failed", "Review record · Waiting", "Write record · Parked"]);
    assert.deepEqual(buttons.map(button => button.getAttribute("aria-current")), [null, null, "step"]);
  });

  it("reads Parked on the open substep of a parked step only", async () => {
    const substeps: LogTimelineStage["substeps"] = [
      { id: "open", label: "Open the form", state: "completed", durationLabel: "2s" },
      { id: "check", label: "Check the entries", state: "unrecorded", statusLabel: "Partly recorded" },
      { id: "save", label: "File Termination", state: "parked" },
      { id: "receipt", label: "Read the receipt", state: "pending" },
    ];
    await mount([
      { id: "a", stepId: "a", label: "Write record", state: "parked", substeps },
      { id: "b", stepId: "b", label: "Stop record", state: "cancelling", substeps },
    ]);
    const rows = () => Array.from(document.querySelectorAll(".log-step-card li"), row => row.textContent);
    await focus(/Write record/u);
    assert.deepEqual(rows(), ["Open the form2s", "Check the entriesPartly recorded", "File TerminationParked", "Read the receipt"]);
    await focus(/Stop record/u);
    assert.deepEqual(rows(), ["Open the form2s", "Check the entriesPartly recorded", "File Termination", "Read the receipt"]);
  });

  it("lists a focused step's substeps with their durations", async () => {
    await mount();
    await focus(/Read hire data/u);
    const card = document.querySelector(".log-step-card");
    assert.ok(card !== null, "focus opens the card");
    const rows = Array.from(card.querySelectorAll("li")).map(li => li.textContent);
    assert.deepEqual(rows, ["Open CRM2s", "Find the record", "Copy fields"]);
  });

  it("names a passed step's missing record in the strip, its accessible name and its card", async () => {
    await mount([
      { id: "a", stepId: "a", label: "Identity approval", state: "unrecorded", statusLabel: "Partly recorded", time: "09:10:00", substeps: [
        { id: "a1", label: "Read employee", state: "completed" },
        { id: "a2", label: "Approve match", state: "unrecorded", statusLabel: "Not recorded" }] },
      { ...stages[0], id: "b", stepId: "b", label: "UCPath transaction" }]);
    const [approve, ucpath] = Array.from(document.querySelectorAll("nav button"));
    assert.equal(approve.getAttribute("aria-label"), "Approve · Identity approval · Partly recorded · 09:10:00");
    assert.equal(approve.querySelector(".log-meta")?.textContent, "Partly recorded");
    assert.deepEqual([approve, ucpath].map(button => button.getAttribute("aria-current")), [null, "step"]);
    await focus(/Identity approval/u);
    assert.deepEqual(Array.from(document.querySelectorAll(".log-step-card li"), row => row.textContent), ["Read employee", "Approve matchNot recorded"]);
  });

  it("gives a passed step without a full record a bar no other state has", async () => {
    const others: readonly LogTimelineState[] = ["completed", "active", "waiting", "parked", "interrupted", "cancelling", "failed", "pending", "skipped", "cancelled"];
    await mount([...others, "unrecorded" as const].map(state => ({ id: state, label: state, state, substeps: [] })));
    const bars = Array.from(document.querySelectorAll("nav .log-word + span"), bar => bar.className);
    assert.equal(bars.length, others.length + 1);
    assert.deepEqual(others.filter((_, index) => bars[index] === bars.at(-1)), []);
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
