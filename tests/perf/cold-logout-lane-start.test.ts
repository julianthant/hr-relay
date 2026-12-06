import assert from "node:assert/strict";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../src/backend/app/composition/dashboard/profile-session-routes.js";
import { rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { createProfileSession } from "../../src/backend/profiles/profile-session.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { PublicProfileStateSchema } from "../../src/models/profiles/public-profile.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../support/fixtures/preflight-seams.js";
import { BOUND_FIXTURE_SIGN_IN, createBoundProfileFixture } from "../support/helpers/admission-fixture.js";

const laneStart = vi.hoisted((): { mode: "parallel" | "staggered"; hosts: DashboardReadLanes[] } =>
  ({ mode: "parallel", hosts: [] }));
vi.mock("../../src/backend/storage/sqlite/dashboard-read-host.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../src/backend/storage/sqlite/dashboard-read-host.js")>();
  return { ...original, createDashboardReadHost: (input: Parameters<typeof original.createDashboardReadHost>[0]) => {
    const host = original.createDashboardReadHost({ ...input, lanes: ["navigation", "search"], start: laneStart.mode });
    laneStart.hosts.push(host);
    return host;
  } };
});

function leavePendingLogout(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  let database: AuthorityDatabase | undefined;
  const session = createProfileSession({ machineRoot: fixture.machine.stateRoot, admission: fixture.machine, clock: systemClock,
    activity: { hasUnquiescedWork: () => true }, prepareLogout: () => {
      assert.ok(database);
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error: unknown): never { throw error; } };
    } });
  const at = systemClock.now().toISOString();
  try {
    const active = session.signIn({ ...BOUND_FIXTURE_SIGN_IN, at });
    assert.ok(active.state === "active");
    const owner = fixture.machine.profiles.admitProfile(active.profileId);
    try {
      database = AuthorityDatabase.open(owner, { path: fixture.path, openMode: "read-write", migrationOwner: "cold-logout", busyTimeoutMs: 250 },
        systemClock, undefined, undefined, undefined, createCredentialStore({ admission: owner, stateRoot: owner.stateRoot }));
      const logout = session.logOut(active.token, { at });
      assert.ok(logout.state === "cancelling" && logout.operationId);
      return join(fixture.machine.stateRoot, "machine", "operations", `${logout.operationId}.json`);
    } finally { database?.close(); owner.release(); }
  } finally { session.close(); }
}

it.for(["parallel", "staggered"] as const)("measures sign-in after a cancelled cold logout with a %s lane start", async (mode, { annotate }) => {
  const fixture = await createBoundProfileFixture();
  let lifetime: RuntimeLifetimeLock | undefined;
  let admission: ReturnType<typeof acquireEntrypointAdmission> | undefined;
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  laneStart.mode = mode;
  laneStart.hosts.length = 0;
  try {
    const operationPath = leavePendingLogout(fixture);
    await fixture.closeController();
    lifetime = await RuntimeLifetimeLock.acquire(fixture.lifetime.port);
    admission = acquireEntrypointAdmission(fixture.workspace, "shared", lifetime);
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
    app = await composeDashboardApplication({ admission, lifetimeLock: lifetime, repoRoot: fixture.workspace,
      isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, clock: systemClock, env: {},
      preflightRunnerFactory: healthyRuntimePreflightRunners });
    const base = `http://127.0.0.1:${app.port}`;
    const signIn = async () => {
      const response = await fetch(`${base}/api/v1/profile/sign-in`, { method: "POST",
        headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(BOUND_FIXTURE_SIGN_IN) });
      assert.equal(response.status, 200);
      return PublicProfileStateSchema.parse(await response.json());
    };
    assert.equal((await signIn()).state, "cancelling");
    const started = systemClock.monotonicMs(), cpu = process.cpuUsage();
    await vi.waitFor(() => assert.equal(existsSync(operationPath), false), { timeout: 30_000 });
    const state = await signIn();
    const signInActiveMs = systemClock.monotonicMs() - started, used = process.cpuUsage(cpu);
    assert.equal(state.state, "active");

    assert.equal(laneStart.hosts.length, 1);
    const [host] = laneStart.hosts;
    assert.ok(host);
    await host.ready;
    const laneReadyMs = systemClock.monotonicMs() - started;
    const { bootMs } = host.status();
    assert.equal(bootMs.length, 2);
    await annotate(JSON.stringify({ measure: "cold-logout sign-in", mode, signInActiveMs, processCpuMs: (used.user + used.system) / 1_000,
      laneReadyMs, laneBootMs: bootMs }));
  } finally {
    await app?.stop();
    admission?.release();
    await lifetime?.close();
    await fixture.close();
    laneStart.hosts.length = 0;
  }
});
