import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { z } from "zod";

const sound = "preferences.notifications.sound";
const events: string[] = [];
const patches: unknown[] = [];
let changed = false;
const restore = vi.fn(() => {
  events.push("restore");
  changed = false;
  return { state: "applied" };
});
let reads = 0;
const client = {
  readProfileSession: () => ({ state: "signed-out" }),
  editableSettings() {
    reads++;
    return { revision: changed ? 2 : 1, sections: [{ leaves: [{ path: sound, source: changed ? "user" : "default",
      effectiveValue: changed ? "none" : "default", settingsValue: changed ? "none" : undefined }] }] };
  },
  applySettings: restore,
};

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  fork: () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("message", { type: "hrauto-dashboard-ready", port: 1234 }));
    return Object.assign(child, {
      send: () => child.emit("message", { type: "g4-started" }),
      kill: () => {
        events.push("stop");
        child.emit("close", 0, null);
      },
      exitCode: null, signalCode: null,
    });
  },
}));
vi.mock("../../../scripts/profiles/copy-signin.js", () => ({ operatorCredentials: () => ({}), resumeKey: "fixture" }));
vi.mock("../../../src/backend/app/bootstrap/secure-env-bootstrap.js", () => ({ SHUTDOWN_BACKUP_WAIT_MS: 1000 }));
vi.mock("../../../src/dashboard/client/index.js", () => ({
  createDashboardClient: ({ fetchImpl }: { fetchImpl: (url: string) => Promise<Response> }) => ({
    ...client, async signInProfile() {
      await fetchImpl("http://127.0.0.1:1234/session");
      return { state: "active", profileId: "fixture", duoState: "ready" };
    },
  }),
}));
vi.mock("../../../src/models/dashboard/bootstrap.js", () => ({ FrontendBootstrapWireSchema: z.unknown() }));
vi.mock("../../../src/models/dashboard/subscription.js", () => ({ DashboardStreamEnvelopeSchema: z.unknown() }));
vi.mock("../../../src/models/dashboard/calendar.js", () => ({ CalendarWireSchema: z.unknown() }));
vi.mock("../../../src/models/dashboard/search.js", () => ({ CrossDateSearchPageSchema: z.unknown() }));
vi.mock("../../../src/rules/commands/commands.js", () => ({ CommandResultSchema: z.unknown(), SettingsCommandRequestSchema: z.unknown() }));
vi.mock("../../../src/models/config/settings.js", () => ({ SettingsPatchSchema: z.unknown(), deriveSettingsPatchFingerprint: () => "fixture" }));
vi.mock("../../../scripts/bench/read-lanes-queue-rows.js", () => ({ fetchG4Days: vi.fn(), g4DayEvidence: vi.fn() }));
vi.mock("../../../scripts/bench/read-lanes-log-push.js", () => ({ readG4LogPush: vi.fn() }));
vi.mock("../../../scripts/bench/read-lanes-g4-backend.js", () => ({ G4ProbeSchema: z.unknown() }));
vi.mock("../../../scripts/bench/profile-clone.js", () => ({ assertBenchRunsParked: vi.fn() }));

function browserFetch(path: string, init: RequestInit) {
  const url = new URL(path, "http://localhost");
  expect(new Headers(init.headers).get("x-relay-session")).toBe("fixture");
  events.push(url.pathname);
  if (url.pathname === "/events/v1") {
    const day = url.searchParams.get("topics")?.split(":")[1];
    const snapshot = { type: "snapshot", payload: { day, queueSurfaces: [{}] } };
    return new Response(`data: {"type":"hello"}\n\ndata: ${JSON.stringify(snapshot)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }
  if (url.pathname === "/api/v1/search") return new Response("", { status: 503 });
  if (url.pathname === "/api/v1/calendar") return Response.json({ day: url.searchParams.get("day") });
  const command = z.object({ commandId: z.string(), payload: z.object({ patch: z.unknown() }) }).parse(JSON.parse(z.string().parse(init.body)));
  patches.push(command.payload.patch);
  changed = true;
  return Response.json({ state: "applied", commandId: command.commandId, settingsRevision: 2 });
}

const locator = { isVisible: () => true, getByRole: () => locator, evaluate: vi.fn(), click: vi.fn(), waitFor: vi.fn(), first: () => locator };
const page = {
  getByRole: () => locator, locator: () => locator, goto: vi.fn(), waitForURL: vi.fn(),
  waitForResponse: () => ({ json: () => ({ actor: { id: "fixture" } }), ok: () => true }),
  evaluate(fn: (input: unknown) => unknown, input?: unknown): unknown {
    if (input === undefined) return { start: 1, end: 2 };
    const result: unknown = runInNewContext(`(${fn.toString()})(input)`, { input, performance, AbortSignal, TextDecoder, Promise,
      window: { relayG4WorkStart: Promise.resolve() }, fetch: browserFetch });
    return result;
  },
};
vi.mock("playwright", () => ({ chromium: { launch: () => ({
  newContext: () => ({ setDefaultTimeout: vi.fn(), route: vi.fn(), newPage: () => page, addInitScript: vi.fn(), pages: () => [page] }),
  close: () => {
    events.push("browser");
    return Promise.resolve();
  },
}) } }));

it("runs browser reads and restores the original sound after a failed contended sample", async () => {
  const { measureG4 } = await import("../../../scripts/bench/read-lanes-measurement.js");
  vi.stubGlobal("fetch", () => new Response(null, { headers: { "x-relay-resume": "fixture", "x-relay-session": "fixture" } }));
  try {
    await expect(measureG4("A", "development", "copy", { entry: "fixture", days: ["2026-08-03", "2026-08-04"],
      workflow: "fixture", query: "fixture", profileId: "fixture", workerArgs: [], retainClone: vi.fn() }))
      .rejects.toMatchObject({ message: "read-lanes-g4-work-failed", cause: { cause: { cause: {
        message: "read-lanes-g4-contention-workload-failed", errors: [{ message: "companions", cause: { message: "read-lanes-g4-http-503" } }],
      } } } });
    expect(events.filter(event => event === "/events/v1")).toHaveLength(21);
    expect(events.slice(20, 24).sort()).toEqual(["/api/v1/calendar", "/api/v1/commands", "/api/v1/search", "/events/v1"]);
    expect(patches).toEqual([{ [sound]: { set: "none" } }]);
    expect(restore.mock.calls).toMatchObject([[{ target: { expectedRevision: 2 }, payload: { patch: { [sound]: { clear: true } } } }]]);
    expect(reads).toBe(3);
    expect(changed).toBe(false);
    expect(events.slice(-3)).toEqual(["restore", "browser", "stop"]);
  } finally { vi.unstubAllGlobals(); }
});
