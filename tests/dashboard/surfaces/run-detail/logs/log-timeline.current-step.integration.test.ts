// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { projectRunLogs } from "../../../../../src/dashboard/state/run-wiring-adapter.js";
import { LogFeed } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import { LogTimeline } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js";
import { LiveLogContext } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { NotePageSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { createCurrentStepWorld, type CurrentStepRun } from "../../../../support/helpers/backend/current-step-world.js";

const { serve, cleanup } = createCurrentStepWorld();
let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(async () => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  await cleanup();
});

async function open(run: CurrentStepRun) {
  const { detail } = await serve(run);
  const logs = NotePageSchema.parse({ runId: detail.header.runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } });
  const { steps, timeline } = projectRunLogs({ detail, logs, sections: [], unavailableEvidence: [] }, { artifactUrl: id => id });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LiveLogContext.Provider, { value: true },
    createElement(LogTimeline, { stages: timeline, onJump: () => undefined }), createElement(LogFeed, { steps })))));
  return (id: string) => {
    const stage = timeline.find(candidate => candidate.id === id);
    return [stage?.state, stage?.statusLabel, ...stage?.substeps.map(step => step.statusLabel ?? step.state) ?? []];
  };
}

const bars = () => [...document.querySelectorAll<HTMLElement>('nav button, nav [role="group"]')];
const currentBars = () => bars().filter(bar => bar.getAttribute("aria-current") === "step").map(bar => bar.getAttribute("aria-label") ?? "");
const spinning = () => [...document.querySelectorAll('[aria-label="Run logs"] .animate-spin')];
const FILING = { visits: [["approval", "done"], ["file-termination"]], currentNodeId: "file-termination" } as const;

describe("the current step on the timeline and in Logs", () => {
  it.each([
    { name: "a running", run: FILING },
    { name: "a stopping", run: { ...FILING, cancelRequested: true } },
  ] as const)("marks only the filing step of $name run after a finished review", async ({ run }) => {
    const stage = await open(run);
    assert.deepEqual(stage("identity-review").slice(0, 2), ["pending", "Partly recorded"]);
    assert.deepEqual(stage("ucpath-transaction"), ["active", undefined, "active", "pending"]);
    assert.equal(currentBars().length, 1);
    assert.equal(bars().filter(bar => /Partly recorded/u.test(bar.getAttribute("aria-label") ?? "")).length, 1);
    assert.equal(spinning().length, 1);
    assert.ok(spinning().every(icon => icon.classList.contains("motion-reduce:animate-none")));
  });

  it("closes a lost end in the bar, its card and the Logs line together", async () => {
    const stage = await open({ visits: [["pending-set"], ["file-termination"]], currentNodeId: "file-termination" });
    assert.deepEqual(stage("pending-termination"), ["pending", "Not recorded", "Not recorded", "Not recorded"]);
    assert.equal(currentBars().length, 1);
    const unrecorded = bars().filter(bar => bar.getAttribute("aria-label")?.includes("Not recorded"));
    assert.equal(unrecorded.length, 5);
    assert.match(unrecorded[4].getAttribute("aria-label") ?? "", /pending termination/iu);
    await act(async () => unrecorded[4].focus());
    assert.equal(document.querySelector(".log-step-card")?.textContent?.match(/Not recorded/gu)?.length, 3);
    const lines = document.querySelector('[aria-label="Run logs"]')?.textContent ?? "";
    assert.equal(lines.match(/· Not recorded/gu)?.length, 1);
    assert.equal(lines.match(/· Running/gu)?.length, 1);
    assert.equal(spinning().length, 1);
  });

  it("says Not recorded for earlier steps without a record and Upcoming only for later ones", async () => {
    const stage = await open(FILING);
    for (const id of ["kuali-extraction", "identity-check", "kronos-timecard", "pending-termination"]) {
      assert.deepEqual(stage(id).slice(0, 2), ["pending", "Not recorded"], id);
    }
    assert.deepEqual(stage("kuali-finalization").slice(0, 2), ["pending", undefined]);
  });

  it("closes every open Logs line once the run has ended", async () => {
    await open({ visits: [["approval"], ["file-termination"]], currentNodeId: "file-termination", ended: "cancelled" });
    const lines = document.querySelector('[aria-label="Run logs"]')?.textContent ?? "";
    assert.equal(lines.match(/· Not recorded/gu)?.length, 2);
    assert.doesNotMatch(lines, /· Running/u);
    assert.equal(spinning().length, 0);
    assert.equal(currentBars().filter(label => /In progress/u.test(label)).length, 0);
  });

  it.each([
    { name: "still open", record: "review-open", label: "Not reached" },
    { name: "answered", record: "review-answered", label: "Not recorded" },
    { name: "answered with its answer event lost", record: "review-answer-event-lost", label: "Not recorded" },
  ] as const)("labels the steps after a review that was $name when the run was cancelled", async ({ record, label }) => {
    const stage = await open({ visits: [["comparison", "done"], ["identity-approval", record]], ended: "cancelled" });
    assert.equal(stage("identity-review").at(-1), label);
    assert.deepEqual(stage("kuali-finalization").slice(0, 2), ["pending", label]);
  });

  it("leaves a step Upcoming when the run moved back to an earlier stage before reaching it", async () => {
    const stage = await open({ visits: [["pending-set", "done"], ["comparison"]], currentNodeId: "comparison" });
    assert.deepEqual(stage("pending-termination"), ["pending", "Partly recorded", "completed", "pending"]);
    assert.equal(currentBars().length, 1);
    assert.equal(spinning().length, 1);
  });
});
