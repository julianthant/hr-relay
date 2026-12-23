// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { QueueSurfaceWireSchema, type StepInterruptWire } from "../../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE } from "../../../../support/fixtures/dashboard/fixture-day.js";

const { useRunWiring, projectRunLogs } = vi.hoisted(() => ({ useRunWiring: vi.fn(), projectRunLogs: vi.fn() }));
vi.mock("../../../../../src/dashboard/state/client-context-model.js", () => ({ useDashboardClient: () => ({}), useDashboardCommandBinding: () => undefined, useDashboardReadOnlyReason: () => undefined }));
vi.mock("../../../../../src/dashboard/state/run-wiring-adapter.js", () => ({ projectRunLogs, useRunWiring }));
vi.mock("../../../../../src/dashboard/surfaces/run-detail/review/review.js", () => ({ RunReview: () => null }));

const timeline: readonly LogTimelineStage[] = [
  { id: "read", label: "Read", state: "completed", substeps: [] },
  { id: "verify", label: "Verify", state: "active", substeps: [] },
  { id: "finish", label: "Finish", state: "pending", substeps: [] },
];
const running = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.status === "running")!;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useRunWiring.mockReset(); projectRunLogs.mockReset();
  useRunWiring.mockReturnValue({ state: "loaded", snapshot: { detail: { header: { title: "Lookup" }, availableSections: ["logs"] }, logs: {}, unavailableEvidence: [] } });
  projectRunLogs.mockReturnValue({ steps: [], timeline });
});

function render(state: "running" | "pause-pending" | "paused" | "unavailable", interrupt?: StepInterruptWire, withheld?: string): string {
  const row = QueueSurfaceWireSchema.parse({ ...running,
    pauseControl: { state, expectedVersion: running.rowRevision, ...(state === "paused" && withheld === undefined ? { command: "resume" } : {}) },
    ...(withheld === undefined ? {} : { liveMessage: { state: "present", value: withheld } }),
    ...(interrupt === undefined ? {} : { interrupt }) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } })));
}

describe("Logs timeline shows the served pause control and interrupt", () => {
  it("adds no pause line while running or unavailable", () => {
    assert.doesNotMatch(render("running"), /Pause recorded|This step/u);
    assert.doesNotMatch(render("unavailable"), /Pause recorded|This step/u);
  });
  it("names a pending pause by the served interrupt", () => {
    assert.match(render("pause-pending", { action: "pause", step: "cancel" }), /This step will restart/u);
    assert.match(render("pause-pending", { action: "pause", step: "finish-write" }), /Finishing the save first/u);
  });
  it("names the stop when the run is both pausing and stopping", () => {
    const both = render("pause-pending", { action: "stop", step: "cancel" });
    assert.match(both, /This step is cancelled/u);
    assert.doesNotMatch(both, /will restart/u);
  });
  it("records a completed pause", () => {
    assert.match(render("paused"), /Pause recorded\. Resume to continue\./u);
  });
  it("gives a paused run whose Resume is withheld the served wait reason instead of the Resume prompt", () => {
    const wait = "Retried members are still running. Resume when they finish.";
    const held = render("paused", undefined, wait);
    assert.match(held, /Retried members are still running\. Resume when they finish\./u);
    assert.doesNotMatch(held, /Pause recorded/u);
    assert.match(render("paused"), /Pause recorded\. Resume to continue\./u);
  });
});

it("says why a run cannot start before its first recorded step, inside the log area", () => {
  const queued = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.status === "queued");
  assert.ok(queued);
  const row = QueueSurfaceWireSchema.parse({ ...queued, notStarting: { code: "DUO_READY_CREDENTIAL_REQUIRED", summary: "Duo isn't set up. Set it up in Settings." } });
  projectRunLogs.mockReturnValue({ timeline,
    steps: [{ id: "first", time: "09:31:00", title: "First recorded step", entries: [{ kind: "note", id: "note", time: "09:31:00", message: "Recorded" }] }] });
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } })));
  const text = host.querySelector('[role="region"][aria-label="Run logs"]')?.textContent ?? "";
  assert.ok(text.includes("Duo isn't set up. Set it up in Settings."));
  assert.ok(text.indexOf("Duo isn't set up.") < text.indexOf("First recorded step"));
});

it("shows a queued run's served worker setup refusal in Logs", () => {
  const queued = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.status === "queued");
  assert.ok(queued);
  const row = QueueSurfaceWireSchema.parse({ ...queued, notStarting: { code: "DUO_READY_CREDENTIAL_REQUIRED",
    summary: "Duo isn't set up. Set it up in Settings." } });
  const log = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } })));
  assert.match(log, /Duo isn&#x27;t set up\. Set it up in Settings\./u);
});
