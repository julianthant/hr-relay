import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

vi.mock("../../../scripts/profiles/copy-signin.js", () => ({ operatorCredentials: () => ({}), resumeKey: "fixture" }));
vi.mock("../../../src/backend/app/bootstrap/secure-env-bootstrap.js", () => ({ SHUTDOWN_BACKUP_WAIT_MS: 1000 }));
const stopBrowser = vi.fn<(timeout: number, force: boolean) => Promise<void>>();
const fork = vi.fn<() => EventEmitter>();
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), fork,
}));
vi.mock("../../../src/backend/runtime/browser/native-browser.js", () => ({ DEFAULT_BROWSER_LAUNCHER: {
  launch({ ownedProcess }: { ownedProcess: (process: { stop: typeof stopBrowser }) => void }) {
    ownedProcess({ stop: stopBrowser });
    throw new Error("fixture-launch-failed");
  },
} }));
vi.mock("../../../src/dashboard/client/index.js", () => ({
  createDashboardClient: ({ fetchImpl }: { fetchImpl: (url: string) => Promise<Response> }) => ({
    readProfileSession: () => ({ state: "signed-out" }),
    async signInProfile() {
      await fetchImpl("http://127.0.0.1:1234/session");
      return { state: "active", profileId: "fixture", duoState: "ready" };
    },
  }),
}));

it.each([
  [0, true, "fixture-launch-failed"],
  [1, true, "footprint-backend-clean-shutdown-unproved"],
  [0, false, "footprint-dashboard-Chromium-closure-unproved"],
] as const)("checks clone retention for backend exit %i and browser closure %s", async (code, browserClosed, failure) => {
  const events: string[] = [];
  stopBrowser.mockImplementation(() => {
    events.push("browser");
    return browserClosed ? Promise.resolve() : Promise.reject(new Error("fixture-stop-failed"));
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null,
    kill(signal: string) {
      events.push(signal);
      child.emit("close", code, null);
    },
  });
  fork.mockImplementationOnce(() => {
    queueMicrotask(() => child.emit("message", { type: "hrauto-dashboard-ready", port: 1234 }));
    return child;
  });
  stopBrowser.mockClear();
  vi.stubGlobal("fetch", () => new Response(null, { headers: { "x-relay-resume": "fixture" } }));
  try {
    const { trial } = await import("../../../scripts/bench/footprint-trial.js");
    await expect(trial({ workspace: "copy", builtServe: "serve.js", entry: import.meta.url, signal: new AbortController().signal,
      logTarget: { runId: "fixture", day: "2026-08-03" }, profileId: "fixture", retainClone: () => { events.push("retain"); } })).rejects.toThrow(failure);
    expect(events).toEqual(code === 0 && browserClosed ? ["SIGTERM", "browser"] : ["SIGTERM", "browser", "retain"]);
    expect(stopBrowser).toHaveBeenCalledWith(30_000, true);
  } finally { vi.unstubAllGlobals(); }
});
