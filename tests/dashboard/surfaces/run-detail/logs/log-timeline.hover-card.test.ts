// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { endedTimeline } from "../../../../../src/dashboard/state/run-log-ended-stages.js";
import { LogTimeline } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js";
import type { LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { DryRunPreviewWireSchema, RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { AT, detail } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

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
function endedRun(status: "done" | "cancelled" | "failed", preview?: unknown) {
  const base = detail();
  const outcome = { state: "terminal", completedAt: AT, ...(status === "done" ? { result: "partial", rehearsal: true } : { result: status }) };
  return { detail: RunDetailWireSchema.parse({ ...base, header: { ...base.header, status }, outcome }),
    preview: preview === undefined ? undefined : DryRunPreviewWireSchema.parse(preview) };
}
const strip = () => Array.from(document.querySelectorAll("nav button"), button => [button.ariaLabel, button.querySelector(".log-meta > span")?.textContent]);
const cardText = () => [document.querySelector(".log-step-card-meta")?.textContent,
  ...Array.from(document.querySelectorAll(".log-step-card-rows li"), row => row.textContent)];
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

  it("shows how an ended step finished in its bar, name and card", async () => {
    await mount([
      { id: "part", stepId: "part", label: "Save contacts", state: "pending", statusLabel: "Partly run", time: "09:10:00", durationLabel: "3s", substeps: [
        { id: "plan", label: "Plan the save", state: "completed", durationLabel: "3s" }, { id: "save", label: "Save", state: "pending", statusLabel: "Not run" }] },
      { id: "unrun", stepId: "unrun", label: "File the request", state: "pending", statusLabel: "Not run", substeps: [] },
      stages[1],
    ]);
    const buttons = Array.from(document.querySelectorAll("nav button"));
    assert.deepEqual(buttons.map(button => button.ariaLabel), ["Save contacts · Partly run · 09:10:00 · 3s", "File the request · Not run", "Write record · Upcoming"]);
    assert.deepEqual(buttons.map(button => button.querySelector(".log-meta > span")?.textContent), ["Partly run", "Not run", undefined]);
    await focus(/Save contacts/u);
    assert.equal(document.querySelector(".log-step-card-meta")?.textContent, "Partly run · 3s");
    assert.deepEqual(Array.from(document.querySelectorAll(".log-step-card-rows li"), row => row.textContent), ["Plan the save3s", "SaveNot run"]);
  });

  const save: LogTimelineStage = { id: "save", stepId: "save", label: "Save contacts", state: "pending", time: "09:10:00", durationLabel: "3s", substeps: [
    { id: "plan", label: "Plan the save", state: "completed", durationLabel: "3s" }, { id: "write", label: "Save", state: "pending" }] };

  it.each([
    { result: "an earlier save", label: "Already present", bar: "Already present", preview: { state: "available", coverage: "full", stages: [
      { id: "write", label: "Save", state: "exercised", detail: "Already in UCPath; the form was not staged." }] } },
    { result: "an unreadable result", label: "Not recorded", bar: "Partly recorded", preview: { state: "unavailable", reason: "preview-result-unreadable" } },
  ])("shows $result in the bar, name and card of a finished dry run", async ({ label, bar, preview }) => {
    await mount(endedTimeline([save], endedRun("done", preview)));
    assert.deepEqual(strip(), [[`Save contacts · ${bar} · 09:10:00 · 3s`, bar]]);
    await focus(/Save contacts/u);
    assert.deepEqual(cardText(), [`${bar} · 3s`, "Plan the save3s", `Save${label}`]);
  });

  it("does not say a cancelled parent never reached the child runs it may have started", async () => {
    await mount(endedTimeline([
      { id: "people", stepId: "people", label: "Save each person", state: "cancelled", time: "09:10:00", durationLabel: "2s", substeps: [
        { id: "plan", label: "Plan the runs", state: "completed", durationLabel: "2s" }, { id: "people-run", label: "Start each person's run", state: "pending" }] },
      { id: "file", stepId: "file", label: "File the request", state: "pending", substeps: [{ id: "file-it", label: "File it", state: "pending" }] },
    ], endedRun("cancelled")));
    assert.deepEqual(strip(), [["Save each person · Cancelled · 09:10:00 · 2s", "Cancelled"], ["File the request · Not recorded", "Not recorded"]]);
    await focus(/Save each person/u);
    assert.deepEqual(cardText(), ["Cancelled · 2s", "Plan the runs2s", "Start each person's runNot recorded"]);
  });

  const opened: LogTimelineStage = { ...save, state: "active", substeps: [save.substeps[0], { ...save.substeps[1], state: "active" }] };
  const failedNext: LogTimelineStage = { id: "file", stepId: "file", label: "File the request", state: "failed", time: "09:11:00", substeps: [] };

  it.each([
    { run: "a crashed run", status: "failed", items: [opened], current: [] },
    { run: "a completed run", status: "done", items: [opened], current: [] },
    { run: "a run that failed at a later step", status: "failed", items: [opened, failedNext], current: ["File the request · Failed · 09:11:00"] },
  ] as const)("does not mark a step without a recorded end as current in $run", async ({ status, items, current }) => {
    await mount(endedTimeline(items, endedRun(status)));
    assert.deepEqual(strip()[0], ["Save contacts · Partly recorded · 09:10:00 · 3s", "Partly recorded"]);
    assert.deepEqual(Array.from(document.querySelectorAll('nav [aria-current="step"]'), button => button.ariaLabel), current);
    await focus(/Save contacts/u);
    assert.deepEqual(cardText(), ["Partly recorded · 3s", "Plan the save3s", "SaveNot recorded"]);
  });

  it("keeps a stage that waits on a child run current and says its earlier step has no recorded end", async () => {
    const child = { id: "child-run", label: "Read the document", state: "pending" } as const;
    await mount(endedTimeline([{ ...opened, state: "waiting", substeps: [...opened.substeps, child] }], { detail: detail(), preview: undefined }));
    assert.deepEqual(Array.from(document.querySelectorAll('nav [aria-current="step"]'), button => button.ariaLabel), ["Save contacts · Waiting · 09:10:00 · 3s"]);
    await focus(/Save contacts/u);
    assert.deepEqual(cardText(), ["Waiting · 3s", "Plan the save3s", "SaveNot recorded", "Read the document"]);
  });
});
