// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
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

it("keeps a running run's current step In progress", () => {
  const markup = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row: running, workflowLabel: "Person Lookup" } })));
  assert.match(markup, /In progress/u);
});
