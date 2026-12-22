// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { FIXTURE_DAY_WIRE } from "../../../../support/fixtures/dashboard/fixture-day.js";

const { useRunWiring, projectRunLogs } = vi.hoisted(() => ({ useRunWiring: vi.fn(), projectRunLogs: vi.fn() }));
vi.mock("../../../../../src/dashboard/state/client-context-model.js", () => ({
  useDashboardClient: () => ({}), useDashboardCommandBinding: () => undefined, useDashboardReadOnlyReason: () => undefined,
}));
vi.mock("../../../../../src/dashboard/state/run-wiring-adapter.js", () => ({ projectRunLogs, useRunWiring }));
vi.mock("../../../../../src/dashboard/surfaces/run-detail/review/review.js", () => ({ RunReview: () => null }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const row = FIXTURE_DAY_WIRE.queueSurfaces.find(candidate => candidate.status === "running")!;
const snapshot = { detail: { header: { title: "Lookup" }, availableSections: ["logs"] }, logs: {}, unavailableEvidence: [] };
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  projectRunLogs.mockReturnValue({ steps: [], timeline: [] });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => { host.remove(); });

async function alertsOf(resource: object): Promise<(string | null)[]> {
  useRunWiring.mockReturnValue(resource);
  const root = createRoot(host);
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } }))));
  const alerts = [...host.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
  await act(async () => root.unmount());
  return alerts;
}

it("says a failed refresh once, as a tag above the logs it kept", async () => {
  assert.deepEqual(await alertsOf({ state: "failed", snapshot, error: ERROR_CATALOG.LOGS_READ_FAILED_TITLE.text }), ["Couldn't refresh logs"]);
});

it("shows the next step of a refused read", async () => {
  assert.deepEqual(await alertsOf({ state: "failed", retryable: false, error: ERROR_CATALOG.RUN_LOG_DISPLAY_VALUE_UNMAPPED.text }), ["A saved value has no display text. Update the workflow first."]);
});
