import { assertRuntimeLifetimeHeld, runtimeLifetimeLock } from "../../../../support/helpers/backend/runtime-lifetime.js";
import { createHash } from "node:crypto";
import { ProfileSessionRefusedError } from "../../../../../src/backend/profiles/profile-errors.js";
import { DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { it, vi } from "vitest";
import * as httpServer from "../../../../../src/backend/transports/http/http-server.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import * as profileStorage from "../../../../../src/backend/app/composition/profile-runtime.js";
import * as storageCompose from "../../../../../src/backend/storage/maintenance/startup-person-stores.js";

vi.mock("../../../../../src/backend/transports/http/http-server.js", { spy: true });
vi.mock("../../../../../src/backend/app/composition/profile-runtime.js", { spy: true });
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { publicProfileShellFixture as fixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";

for (const fault of ["prior-custody", "wrapped-source-custody", "profile-close"] as const) it(`fences and drains real public transfers before retaining ${fault} shutdown failure`, async () => {
  const controllerLock=await runtimeLifetimeLock();
  const f = await fixture(controllerLock), primary = new Error("fixture custody failure");
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const actualStart = (await vi.importActual<typeof httpServer>("../../../../../src/backend/transports/http/http-server.js")).startDashboardHttpServer;
  const actualProfile = (await vi.importActual<typeof profileStorage>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  let profileForCleanup: ReturnType<typeof actualProfile> | undefined;
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  let outcome: Promise<unknown> | undefined;
  let observedFailure: unknown;
  let injectedCloseCalls = 0;
  const start = vi.spyOn(httpServer, "startDashboardHttpServer").mockImplementation(async input => {
    input.app.get("/held-public-transition", async c => {
      c.req.raw.signal.addEventListener("abort", () => { aborted.resolve(); }, { once: true });
      entered.resolve(); await release.promise; return new Response(null, { status: 204 });
    });
    input.app.get("/prior-custody-fault", () => {
      if (fault === "wrapped-source-custody") throw new Error("fixture request wrapper", { cause: new AggregateError([new AuthoritySourceClosureUnprovedError([primary])]) });
      throw new storageCompose.RuntimeCustodyUncertainError([primary]);
    });
    return actualStart(input);
  });
  const compose = vi.spyOn(profileStorage, "composeProfileRuntime").mockImplementation(input => {
    const profile = actualProfile(input); profileForCleanup = profile;
    return fault === "profile-close" ? { ...profile, logout: { ...profile.logout, async close() { injectedCloseCalls++; throw primary; } } } : profile;
  });
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: controllerLock, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const base = `http://127.0.0.1:${String(runtime.port)}`;
    if (fault !== "profile-close") {
      const response = await fetch(`${base}/prior-custody-fault`);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { state: "error", code: "RUNTIME_CUSTODY_UNCERTAIN" });
    }
    outcome = fetch(`${base}/held-public-transition`).catch((error: unknown) => error);
    await entered.promise;
    let terminal = false;
    const stopping = runtime.stop();
    assert.equal(runtime.stop(), stopping);
    const result = stopping.then(() => { terminal = true; throw new Error("fixture shutdown must refuse"); }, (error: unknown) => {
      terminal = true; observedFailure = error;
    });
    await aborted.promise;
    assert.equal(terminal, false, "profile/lock release cannot precede the admitted public task");
    f.machine.assertLive();
    await assertRuntimeLifetimeHeld(controllerLock);
    release.resolve(); await result; await outcome;
    assert.ok(observedFailure instanceof storageCompose.RuntimeCustodyUncertainError);
    if (fault === "profile-close") {
      const reasons = new Map([
        ["dashboard response closed before finish", "response-closed-before-finish"],
        ["dashboard transfer failure had no local observer", "transfer-observer-missing"],
        ["dashboard shutdown observed transfer cleanup failures", "transport-cleanup-unproved"],
        ["profile-work-drain-unproved", "profile-work-drain-unproved"],
        ["profile-resource-custody-unavailable", "profile-resource-custody-unavailable"],
      ]);
      const project = (value: unknown, depth = 0): unknown => {
        if (depth > 4) return "depth-bound";
        if (!(value instanceof Error)) return { unknownType: typeof value };
        const name = ["Error", "AggregateError", "RuntimeCustodyUncertainError", "DashboardResponseClosedError", "DashboardShutdownError", "AbortError", "TypeError"].includes(value.name) ? value.name : "unknown-error";
        return { name, reason: reasons.get(value.message) ?? { unknownSha256: createHash("sha256").update(value.name).update("\0").update(value.message).digest("hex") },
          ...(value instanceof AggregateError ? { errors: value.errors.slice(0, 8).map((error: unknown) => project(error, depth + 1)) } : {}) };
      };
      assert.equal(injectedCloseCalls, 1, `shutdown must reach the injected profile-close failure; ${JSON.stringify(project(observedFailure))}`);
    }
    const retainsPrimary = (value: unknown): boolean => value === primary || value instanceof AggregateError && value.errors.some(retainsPrimary)
      || value instanceof Error && value.cause !== undefined && retainsPrimary(value.cause);
    assert.equal(retainsPrimary(observedFailure), true, "original closure failure must survive nested custody aggregation");
    await assert.rejects(fetch(`${base}/api/v1/profile/state`));
    f.machine.assertLive();
    await assertRuntimeLifetimeHeld(controllerLock);
    await assert.rejects(runtime.stop(), error => error === observedFailure);
  } finally {
    release.resolve(); await outcome;
    await profileForCleanup?.logout.close();
    start.mockRestore(); compose.mockRestore();
    f.machine.release(); rmSync(f.root, { recursive: true, force: true });
  }
});

for (const fault of ["prior-custody", "transport-cancellation"] as const) it(`drains genuine selected producers despite ${fault} while retaining profile custody`, async () => {
  const controllerLock=await runtimeLifetimeLock();
  const f = await fixture(controllerLock), primary = new Error("fixture selected custody failure");
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const actualStart = (await vi.importActual<typeof httpServer>("../../../../../src/backend/transports/http/http-server.js")).startDashboardHttpServer;
  const actualProfile = (await vi.importActual<typeof profileStorage>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  let profile!: ReturnType<typeof actualProfile>;
  let context: ReturnType<typeof profile.storage.selectedContext> | undefined;
  let token: string | undefined, preparations = 0, finalCloses = 0;
  const timers = vi.spyOn(globalThis, "setInterval"), clears = vi.spyOn(globalThis, "clearInterval");
  const dashboardHubClose = vi.spyOn(DashboardStreamHub.prototype, "close");
  vi.spyOn(profileStorage, "composeProfileRuntime").mockImplementation(input => {
    profile = actualProfile(input);
    return { ...profile,
      storage: { ...profile.storage, selectedContext(value) { token = value; context = profile.storage.selectedContext(value); return context; }, async prepareSelectedContext(value) { token = value; context = await profile.storage.prepareSelectedContext(value); return context; } },
      logout: { ...profile.logout,
        async awaitClosurePreparation(id) { await profile.logout.awaitClosurePreparation(id); preparations++; },
        async close() { finalCloses++; await profile.logout.close(); },
      },
    };
  });
  vi.spyOn(httpServer, "startDashboardHttpServer").mockImplementation(async input => {
    input.app.get("/prior-selected-fault", () => { throw new storageCompose.RuntimeCustodyUncertainError([primary]); });
    input.app.get("/held-selected-stop", async c => {
      c.req.raw.signal.addEventListener("abort", () => { aborted.resolve(); }, { once: true });
      entered.resolve(); await release.promise; return new Response(null, { status: 204 });
    });
    input.app.get("/throwing-selected-stream", () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); }, cancel() { throw primary; },
    })));
    return actualStart(input);
  });
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, held: Promise<unknown> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: controllerLock, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const base = `http://127.0.0.1:${String(runtime.port)}`;
    const signup = await (await readyPublicSignUp(base)).finish();
    assert.equal(PublicProfileStateSchema.parse(await signup.json()).state, "active");
    assert.ok(context !== undefined && token !== undefined);
    context.database.getMeta(); profile.storage.assertCurrent(token);
    if (fault === "prior-custody") {
      const response = await fetch(`${base}/prior-selected-fault`); assert.equal(response.status, 500); await response.arrayBuffer();
    } else {
      const response = await fetch(`${base}/throwing-selected-stream`), reader = response.body?.getReader();
      assert.ok(reader); assert.equal((await reader.read()).done, false);
    }
    held = fetch(`${base}/held-selected-stop`).catch((error: unknown) => error); await entered.promise;
    const ownedTimers = timers.mock.results.filter(result => result.type === "return").map(result => result.value);
    assert.ok(ownedTimers.length >= 2);
    let terminal = false;
    const stopped = runtime.stop();
    const outcome = stopped.then(() => { terminal = true; throw new Error("fixture shutdown must refuse"); }, (error: unknown) => { terminal = true; return error; });
    await aborted.promise; assert.equal(terminal, false); assert.equal(finalCloses, 0);
    release.resolve(); const error = await outcome; await held;
    assert.ok(error instanceof storageCompose.RuntimeCustodyUncertainError);
    const retainsPrimary = (value: unknown): boolean => value === primary || value instanceof AggregateError && value.errors.some(retainsPrimary)
      || value instanceof Error && value.cause !== undefined && retainsPrimary(value.cause);
    assert.equal(retainsPrimary(error), true);
    assert.ok(preparations > 0, "actual selected activity cancellation and preparation completed");
    assert.ok(dashboardHubClose.mock.calls.length > 0);
    assert.ok(ownedTimers.every(timer => clears.mock.calls.some(call => call[0] === timer)));
    assert.equal(finalCloses, 0, "unproved transport or prior custody cannot close the profile database");
    context.database.getMeta();
    assert.throws(() => profile.storage.assertCurrent(token!), error => error instanceof ProfileSessionRefusedError && error.code === "PROFILE_SESSION_STALE");
    f.machine.assertLive();
    await assertRuntimeLifetimeHeld(controllerLock);
    await assert.rejects(runtime.stop(), current => current === error);
    await assert.rejects(fetch(`${base}/api/v1/profile/state`));
  } finally {
    release.resolve(); await held;
    if (profile !== undefined) await profile.logout.close();
    vi.restoreAllMocks(); f.machine.release(); rmSync(f.root, { recursive: true, force: true });
  }
});


it("revokes retained selected producers before a genuine in-flight public transport drains", async () => {
  const f = await fixture(), entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const crossed = Promise.withResolvers<unknown>();
  const actualProfile = (await vi.importActual<typeof profileStorage>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  const actualStart = (await vi.importActual<typeof httpServer>("../../../../../src/backend/transports/http/http-server.js")).startDashboardHttpServer;
  let profile: ReturnType<typeof actualProfile> | undefined;
  let context: ReturnType<ReturnType<typeof actualProfile>["storage"]["selectedContext"]> | undefined, token: string | undefined;
  vi.spyOn(profileStorage, "composeProfileRuntime").mockImplementation(input => {
    const actual = actualProfile(input); profile = actual;
    return { ...actual, storage: { ...actual.storage, selectedContext(value) { token = value; context = actual.storage.selectedContext(value); return context; }, async prepareSelectedContext(value) { token = value; context = await actual.storage.prepareSelectedContext(value); return context; } } };
  });
  vi.spyOn(httpServer, "startDashboardHttpServer").mockImplementation(async input => {
    input.app.get("/held-public-revocation", async c => {
      c.req.raw.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve(); await release.promise;
      try { assert.ok(context); context.settings.read(); crossed.resolve("ordinary access survived"); }
      catch (error) { crossed.resolve(error); }
      return new Response(null, { status: 204 });
    });
    return actualStart(input);
  });
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, held: Promise<unknown> | undefined, stopping: Promise<void> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {} });
    const base = `http://127.0.0.1:${String(runtime.port)}`;
    const signup = await (await readyPublicSignUp(base)).finish();
    assert.equal(PublicProfileStateSchema.parse(await signup.json()).state, "active");
    assert.ok(profile !== undefined && context !== undefined && token !== undefined);
    const owner = profile, selected = context, capturedToken = token;
    owner.storage.assertCurrent(capturedToken); selected.settings.read(); selected.protectedSecrets.read();
    const epoch = f.machine.readProfileRegistry().sessionGeneration;
    held = fetch(`${base}/held-public-revocation`).catch((error: unknown) => error); await entered.promise;
    stopping = runtime.stop(); assert.equal(runtime.stop(), stopping);
    await aborted.promise;
    assert.throws(() => owner.storage.assertCurrent(capturedToken), ProfileSessionRefusedError);
    assert.throws(() => selected.settings.read(), ProfileSessionRefusedError);
    assert.throws(() => selected.protectedSecrets.read(), ProfileSessionRefusedError);
    await assert.rejects(selected.accountAuthority.readAuthority(), ProfileSessionRefusedError);
    selected.database.getMeta(); selected.admission.assertLive(); f.machine.assertLive();
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, epoch);
    release.resolve(); await stopping; await held;
    assert.ok(await crossed.promise instanceof ProfileSessionRefusedError);
  } finally {
    release.resolve(); await stopping; await held;
    if (profile !== undefined) await profile.logout.close();
    vi.restoreAllMocks(); f.machine.release(); rmSync(f.root, { recursive: true, force: true });
  }
});
