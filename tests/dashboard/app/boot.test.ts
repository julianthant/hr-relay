import assert from "node:assert/strict";
import { afterEach,it,vi } from "vitest";
import { dashboardReportAccepted, type DashboardErrorReport } from "../../../src/models/events/debug-report.js";

const { report, render } = vi.hoisted(() => ({ report: vi.fn<(input: DashboardErrorReport) => Promise<void>>(), render: vi.fn() }));
vi.mock("../../../src/dashboard/client/index.js", () => ({ createDashboardClient: () => ({ reportError: report }) }));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render }) }));
vi.mock("../../../src/dashboard/app/dashboard-app.js", () => ({ DashboardApp: () => null }));
vi.mock("../../../src/dashboard/app/environment-label.js", () => ({ EnvironmentLabel: () => null }));
vi.mock("../../../src/dashboard/state/client-context.js", () => ({ DashboardClientProvider: () => null }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); report.mockReset(); render.mockReset(); });

it("surfaces rejected error delivery once without recursively reporting it, and disposes the listeners", async () => {
  const browser = new EventTarget();
  const surfaced: Error[] = [];
  const errors: Event[] = [];
  const dispatchError = (error: Error) => {
    const event = Object.assign(new Event("error", { cancelable: true }), { error, message: error.message });
    errors.push(event);
    browser.dispatchEvent(event);
  };
  Object.assign(browser, { location: { origin: "http://localhost:5174", pathname: "/" },
    reportError: (error: Error) => { surfaced.push(error); dispatchError(error); } });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  report.mockRejectedValue(new Error("private delivery failure"));
  const { DashboardReportDeliveryError } = await import("../../../src/dashboard/client/errors.js");
  await import("../../../src/dashboard/app/boot.js");
  assert.equal(render.mock.calls.length, 1);

  dispatchError(new DashboardReportDeliveryError());
  assert.equal(report.mock.calls.length, 0);

  dispatchError(new Error("ordinary error"));
  await vi.waitFor(() => assert.equal(surfaced.length, 1));
  assert.equal(report.mock.calls.length, 1);
  assert.equal(surfaced[0].message, "Dashboard error report was not recorded");
  assert.equal(report.mock.calls[0][0].code, "INTERNAL_FAILURE");
  assert.equal(report.mock.calls[0][0].message, "UnknownCause");
  assert.equal(report.mock.calls[0][0].stack, undefined);
  assert.ok(dashboardReportAccepted(report.mock.calls[0][0]));
  assert.equal(JSON.stringify(surfaced.map(error => error.message)).includes("private"), false);

  browser.dispatchEvent(Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason: new Error("ordinary rejection") }));
  await vi.waitFor(() => assert.equal(surfaced.length, 2));
  assert.equal(report.mock.calls.length, 2);
  assert.equal(report.mock.calls[1][0].code, "INTERNAL_FAILURE");
  assert.equal(report.mock.calls[1][0].message, "UnknownCause");
  assert.equal(report.mock.calls[1][0].stack, undefined);
  assert.ok(errors.every(event => !event.defaultPrevented));

  browser.dispatchEvent(new Event("pagehide"));
  dispatchError(new Error("after pagehide"));
  browser.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("after pagehide") }));
  assert.equal(report.mock.calls.length, 2);
});

it("reports a typed client error with closed fields when its stack and URL contain HR text", async () => {
  const browser = new EventTarget();
  Object.assign(browser, { location: { origin: "http://localhost:5174", pathname: "/River-Example" } });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  report.mockResolvedValue(undefined);
  const { DashboardClientError } = await import("../../../src/dashboard/client/errors.js");
  await import("../../../src/dashboard/app/boot.js");
  const error = new DashboardClientError({ kind: "network", message: "Synthetic employee River Example" });
  const hrFrame = "src/synthetic/River-Example.ts:12:4";
  error.stack = `DashboardClientError: ${error.message}\n    at /synthetic/worktree/${hrFrame}`;
  browser.dispatchEvent(Object.assign(new Event("error"), { error }));
  assert.equal(report.mock.calls.length, 1);
  const [payload] = report.mock.calls[0];
  assert.equal(payload.code, "DASHBOARD_READ_FAILED");
  assert.equal(payload.reason, "network-failed");
  assert.equal(payload.message, "DashboardClientError");
  assert.equal(payload.route, "/");
  assert.equal(JSON.stringify(payload).includes("River-Example"), false);
  assert.equal(payload.stack, undefined);
  assert.ok(dashboardReportAccepted(payload));
});

it("reports errors and rejections after persisted pagehide and pageshow, then disposes on final hide", async () => {
  const browser = new EventTarget();
  Object.assign(browser, { location: { origin: "http://localhost:5174", pathname: "/" } });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  report.mockResolvedValue(undefined);
  await import("../../../src/dashboard/app/boot.js");
  browser.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  browser.dispatchEvent(Object.assign(new Event("error"), { error: new Error("restored error") }));
  browser.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("restored rejection") }));
  assert.deepEqual(report.mock.calls.map(([input]) => input.code), ["INTERNAL_FAILURE", "INTERNAL_FAILURE"]);
  browser.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  browser.dispatchEvent(Object.assign(new Event("error"), { error: new Error("disposed error") }));
  browser.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("disposed rejection") }));
  assert.equal(report.mock.calls.length, 2);
});

it("ignores the browser's deferred ResizeObserver notice but still reports other error events without an Error", async () => {
  const browser = new EventTarget();
  Object.assign(browser, { location: { origin: "http://localhost:5174", pathname: "/" } });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  report.mockResolvedValue(undefined);
  await import("../../../src/dashboard/app/boot.js");
  browser.dispatchEvent(Object.assign(new Event("error"), { error: null, message: "ResizeObserver loop completed with undelivered notifications." }));
  browser.dispatchEvent(Object.assign(new Event("error"), { error: null, message: "Script error." }));
  assert.deepEqual(report.mock.calls.map(([input]) => input.code), ["INTERNAL_FAILURE"]);
});
