// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { createServedClock, ServedClockContext } from "../../../../../src/dashboard/state/served-clock.js";
import { QueueSurfaceWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE } from "../../../../support/fixtures/dashboard/fixture-day.js";

const { useRunWiring, projectRunLogs } = vi.hoisted(() => ({ useRunWiring: vi.fn(), projectRunLogs: vi.fn() }));
vi.mock("../../../../../src/dashboard/state/client-context-model.js", () => ({ useDashboardClient: () => ({}), useDashboardCommandBinding: () => undefined, useDashboardReadOnlyReason: () => undefined }));
vi.mock("../../../../../src/dashboard/state/run-wiring-adapter.js", () => ({ projectRunLogs, useRunWiring }));
vi.mock("../../../../../src/dashboard/surfaces/run-detail/review/review.js", () => ({ RunReview: () => null }));

const running = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.status === "running")!;
const SINCE = "2026-11-27T10:00:00.000Z";
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useRunWiring.mockReturnValue({ state: "loaded", snapshot: { detail: { header: { title: "Lookup" }, availableSections: ["logs"] }, logs: {}, unavailableEvidence: [] } });
  projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => { vi.useRealTimers(); host.remove(); });

describe("Needs Duo wait in Logs", () => {
  it("shows the wait under the step time with one muted line, no info box and no Running line", async () => {
    projectRunLogs.mockReturnValue({
      steps: [{ id: "s1", time: "10:00:00 AM", title: "Search for person", system: "UCPath", entries: [{ kind: "note", id: "n1", time: "10:00:00 AM", message: "Search for person · Running", state: "active" }] }],
      timeline: [{ id: "c1", label: "Search for person", state: "active", substeps: [] }, { id: "c2", label: "Read job data", state: "pending", substeps: [] }],
    });
    const row = QueueSurfaceWireSchema.parse({ ...running, status: "awaiting-approval", updatedAt: "2026-11-27T10:00:05.000Z",
      operatorWait: { state: "present", kind: "duo", system: "ucpath", since: SINCE } });
    const clock = createServedClock("2026-11-27T10:00:05.000Z");
    const root = createRoot(host);
    await act(async () => root.render(createElement(ServedClockContext.Provider, { value: clock },
      createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } })))));
    const text = host.textContent ?? "";
    assert.match(text, /Duo · 5s/u);
    assert.match(text, /Approve the Duo push on your phone to sign in to UCPath\./u);
    assert.doesNotMatch(text, /Approving Duo|· Running/u);
    assert.ok(host.querySelector('nav[aria-label="Run timeline"]'));
    assert.match(host.querySelector('nav[aria-label="Run timeline"] [aria-label^="Search for person"]')?.getAttribute("aria-label") ?? "", /Duo/u);
    await act(async () => { vi.advanceTimersByTime(125_000); });
    assert.match(host.textContent ?? "", /Duo · 2m 10s/u);
    await act(async () => root.unmount());
  });

  it("shows the timeline and the first step heading for a claimed run with no step rows", async () => {
    projectRunLogs.mockReturnValue({ steps: [], timeline: [{ id: "c1", label: "Search for person", state: "pending", system: "UCPath", substeps: [] }, { id: "c2", label: "Read job data", state: "pending", substeps: [] }] });
    const row = QueueSurfaceWireSchema.parse({ ...running, status: "running" });
    const root = createRoot(host);
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } }))));
    assert.equal(host.querySelectorAll('nav[aria-label="Run timeline"] li').length, 2);
    assert.ok(host.querySelector("h3")?.textContent?.includes("Search for person"));
    await act(async () => root.unmount());
  });
});
