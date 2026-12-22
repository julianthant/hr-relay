import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/profile-session-routes.js";
import type { DashboardComposeInput } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import * as profiles from "../../../../../src/backend/app/composition/dashboard/profile-context.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { activeMount } from "../../../../../src/backend/app/composition/dashboard/profile-activation.js";
import { composeDashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/runtime-startup.js";
import { rebuildRuntimeIsolation, runtimeProfile } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { startDashboardHttpServer } from "../../../../../src/backend/transports/http/http-server.js";

const registry = vi.hoisted(() => vi.fn(() => ({ profiles: [{ profileId: "fixture" }] })));
vi.mock("../../../../../src/backend/app/composition/dashboard/profile-context.js", async original => ({
  ...await original<typeof import("../../../../../src/backend/app/composition/dashboard/profile-context.js")>(),
  applicationEnvironment: (input: DashboardComposeInput) => ({
    input, frontend: input.frontend, repoRoot: ".", machine: { readProfileRegistry: registry, readInstallationContext: () => ({ workspace: "." }) },
    clock: manualClock(new Date(0)), env: {},
  }),
  openProfileRuntime: async () => ({ storage: { session: { account: () => ({}) } } }),
}));
vi.mock("../../../../../src/backend/storage/configuration/verifier-store.js", () => ({ createProfileVerifiers: () => ({}) }));
vi.mock("../../../../../src/backend/storage/admission/lifetime-lock.js", () => ({ acquireRuntimeLifetimeLock: async () => ({}) }));
vi.mock("../../../../../src/backend/logs/emergency-faults.js", () => ({ appendEmergencyFault: vi.fn() }));
vi.mock("../../../../../src/backend/transports/http/static-bundle.js", () => ({ openStaticBundle: async () => undefined }));
vi.mock("../../../../../src/backend/transports/http/http-server.js", async original => ({
  ...await original<typeof import("../../../../../src/backend/transports/http/http-server.js")>(),
  startDashboardHttpServer: vi.fn(async () => ({ port: 4100 })),
}));
vi.mock("../../../../../src/backend/app/composition/dashboard/runtime-startup.js", () => ({ composeDashboardRuntime: vi.fn(async () => ({})) }));

const path = "/api/v1/environment";
const host = "127.0.0.1:4100";
const frontend = "localhost:4101";

async function compose(mode: "vite-dev" | "built-bundle") {
  const lifetimeLock = await acquireRuntimeLifetimeLock(0);
  await composeDashboardApplication({ isolation: rebuildRuntimeIsolation, lifetimeLock, backendPortOverride: 0,
    frontendPortOverride: 4101, frontend: mode, frontendProbe: async () => { throw new Error("unexpected probe"); } });
  const app = vi.mocked(startDashboardHttpServer).mock.calls.at(-1)?.[0].app;
  assert.ok(app);
  return app;
}

it("checks the public environment before profile access at startup, while mounted and during recovery", async () => {
  using context = vi.spyOn(profiles, "profileContext");
  const app = await compose("vite-dev");
  const result = context.mock.results.at(-1);
  assert.ok(result?.type === "return");
  const ctx = result.value;
  const refused: HeadersInit[] = [{}, { host: "foreign.invalid:4100" }, { host: "localhost:4102" }, { host, origin: "null" },
    { host, origin: "https://foreign.invalid" }, { host, origin: `http://${frontend}` }];
  const accepted: HeadersInit[] = [{ host }, { host: frontend, origin: `http://${frontend}` }];
  const check = async () => {
    registry.mockClear();
    for (const headers of refused) {
      for (const route of [path, "/api/v1/profile/state"]) {
        const response = await app.request(route, { headers });
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
      }
    }
    for (const headers of accepted) {
      const response = await app.request(path, { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.has("x-relay-session"), false);
      assert.equal(response.headers.has("x-relay-resume"), false);
      assert.deepEqual(await response.json(), { kind: "installed", profile: runtimeProfile });
    }
    assert.equal(registry.mock.calls.length, 0);
  };
  await check();
  assert.deepEqual([ctx.sessions.selection, ctx.sessions.opening], [undefined, undefined]);
  assert.equal((await app.request("/api/v1/unknown")).status, 401);
  await activeMount(ctx)({ state: "active", profileId: "fixture", epoch: 1, token: "synthetic" });
  const transport = vi.mocked(composeDashboardRuntime).mock.calls.at(-1)?.[0].applicationTransport;
  assert.ok(transport);
  const selected = (route: string) => transport.accepts(new Request(`http://${host}${route}`));
  assert.equal(selected(path), false);
  assert.equal(selected("/api/v1/profile/state"), false);
  assert.equal(selected("/api/v1/bootstrap"), true);
  assert.equal(selected("/events"), true);
  await check();
  const active = ctx.sessions.selection;
  assert.ok(active);
  const pending = { ...active, operationId: "fixture", deleting: false };
  ctx.sessions.pending = pending;
  ctx.sessions.selection = undefined;
  ctx.sessions.transitioning = true;
  await check();
});

it("limits the installed bundle environment to the bound backend port", async () => {
  const app = await compose("built-bundle");
  assert.equal((await app.request(path, { headers: { host } })).status, 200);
  assert.equal((await app.request(path, { headers: { host: frontend } })).status, 403);
});
