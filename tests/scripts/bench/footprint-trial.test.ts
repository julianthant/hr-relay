import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

vi.mock("../../../scripts/profiles/copy-signin.js", () => ({ operatorCredentials: () => ({}), resumeKey: "fixture" }));
vi.mock("../../../src/backend/app/bootstrap/secure-env-bootstrap.js", () => ({ SHUTDOWN_BACKUP_WAIT_MS: 1000 }));
vi.mock("../../../src/backend/runtime/browser/native-browser.js", () => ({ DEFAULT_BROWSER_LAUNCHER: {} }));
vi.mock("../../../src/dashboard/client/index.js", () => ({
  createDashboardClient: () => ({ readProfileSession: () => ({ state: "active" }) }),
}));

it.each([
  [0, "footprint-development-session-refused", false],
  [1, "footprint-backend-clean-shutdown-unproved", true],
] as const)("stops a refused trial and checks clone retention for backend exit %i", async (code, failure, retained) => {
  const events: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null,
    kill(signal: string) { events.push(signal); child.emit("close", code, null); },
  });
  vi.doMock("node:child_process", async importOriginal => ({
    ...await importOriginal<typeof import("node:child_process")>(),
    fork: () => {
      queueMicrotask(() => child.emit("message", { type: "hrauto-dashboard-ready", port: 1234 }));
      return child;
    },
  }));
  vi.resetModules();
  const { trial: run } = await import("../../../scripts/bench/footprint-trial.js");
  await expect(run({ workspace: "copy", builtServe: "serve.js", entry: import.meta.url, signal: new AbortController().signal,
    logTarget: { runId: "fixture", day: "2026-08-03" }, profileId: "fixture", retainClone: () => { events.push("retain"); } })).rejects.toThrow(failure);
  expect(events).toEqual(retained ? ["SIGTERM", "retain"] : ["SIGTERM"]);
});
