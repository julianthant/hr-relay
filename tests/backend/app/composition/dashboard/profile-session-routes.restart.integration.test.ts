import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/profile-session-routes.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileProcessQuery } from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { createProfileSessionWorld } from "../../../../support/helpers/backend/profile-session-world.js";
import { publicProfileShellFixture } from "../../../../support/helpers/backend/public-profile-shell.js";
import { runtimeLifetimeLock } from "../../../../support/helpers/backend/runtime-lifetime.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { stoppedLoginStore } from "../../../../support/fixtures/storage/stopped-login.js";
import { createProfileSession } from "../../../../../src/backend/profiles/profile-session.js";
import { createProfileRegistry } from "../../../../../src/backend/profiles/registry.js";
import { initializeRegisteredPersonStores } from "../../../../../src/backend/app/composition/startup-person-stores.js";
import { ProfileSessionLogUnavailableError, readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { ProfileSelectionChangeSchema } from "../../../../../src/models/profiles/profile.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { createCredentialStore } from "../../../../../src/backend/storage/configuration/credential-store.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema, type ProtectedSettingsApplyInput } from "../../../../../src/models/config/protected-settings.js";

const fields = { email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: "2026-11-04T12:00:00.000Z" };

it("refuses a selection change before registry publication when its local transition log is unavailable", async () => {
  const f = await createBoundProfileFixture(), path = join(f.machine.stateRoot, "logs", "boot.jsonl"), held = `${path}.held`;
  const registryPath = join(f.machine.stateRoot, "machine", "profiles.json"), before = readFileSync(registryPath);
  renameSync(path, held); mkdirSync(path);
  try {
    assert.throws(() => createProfileRegistry(f.machine).advanceSession(null), ProfileSessionLogUnavailableError);
    assert.deepEqual(readFileSync(registryPath), before);
    assert.equal(f.machine.readProfileRegistry().activeProfileId, f.admission.profileBinding.profileId);
  } finally { rmdirSync(path); renameSync(held, path); await f.close(); }
});

for (const fault of ["username", "password", "missing", "read", "closure"] as const) {
  it(`keeps the selected profile after opening fails at ${fault}, without admitting refused custody`, async () => {
    const f = await createProfileSessionWorld();
    const signup = { firstName: "Fixture", lastName: "Example", email: fields.email, password: fields.password, createdAt: fields.at };
    const injected = fault === "closure" ? new AuthoritySourceClosureUnprovedError([new Error("synthetic closure failure")]) : new Error("synthetic credential read failure");
    let failing = true, closures = 0;
    const session = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine,
      credentialsFor: owner => {
        if (failing && (fault === "read" || fault === "closure")) throw injected;
        return createCredentialStore({ admission: owner, stateRoot: owner.stateRoot });
      },
      closeStorage: () => { closures++; },
    });
    try {
      const profileId = (await f.signUp(f.open(), signup)).profileId;
      const save = (entries: ProtectedSettingsApplyInput["entries"]) => {
        const owner = f.machine.profiles.admitProfile(profileId);
        try {
          const store = createCredentialStore({ admission: owner, stateRoot: owner.stateRoot });
          assert.equal(store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), writeId: randomUUID(),
            commandFingerprint: "a".repeat(64), expectedRevision: store.read().revision,
            protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, updatedAt: fields.at, entries })).state, "applied");
        } finally { owner.release(); }
      };
      if (fault === "username") save({ ucpathUserId: { set: "other@ucsd.edu" } });
      if (fault === "password") save({ ucpathPassword: { set: "different-fixture-password" } });
      if (fault === "missing") save({ ucpathPassword: { clear: true } });
      const attempt = () => session.openInstallationPerson({ at: fields.at });
      if (fault === "read" || fault === "closure") assert.throws(attempt, error => error === injected);
      else assert.equal(attempt().state, "active");
      assert.equal(f.machine.readProfileRegistry().activeProfileId, profileId);
      assert.deepEqual(f.machine.machine.readProfileOperations(), []);
      if (fault === "closure") {
        assert.equal(closures, 0, "unproved credential custody must remain held");
        return;
      }
      failing = false;
      save({ ucpathUserId: { set: fields.email }, ucpathPassword: { set: fields.password } });
      assert.equal(session.openInstallationPerson({ at: fields.at }).state, "active");
    } finally { session.close(); await f.close(); }
  });
}

it("preserves the selection and refuses each attempt while prior runtime closure is unproved", async () => {
  const f = await createBoundProfileFixture();
  const before = f.machine.readProfileRegistry();
  let closed = false;
  const session = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine,
    sessionChange: () => closed ? { state: "closed" } : { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", message: "Synthetic closure remains unproved." } });
  try {
    for (const attempt of [() => session.openInstallationPerson(fields), () => session.openInstallationPerson({ at: fields.at })]) {
      assert.equal(attempt().state, "refused");
      assert.deepEqual(f.machine.readProfileRegistry(), before);
    }
    closed = true;
    assert.equal(session.openInstallationPerson({ at: fields.at }).state, "active");
  } finally { session.close(); await f.close(); }
});

it("traces the no-password restart sequence across two checkouts without clearing selection", async () => {
  const f = await createBoundProfileFixture({ sharedMachine: true }), clock = manualClock(new Date(fields.at));
  const profileId = f.admission.profileBinding.profileId, registry = createProfileRegistry(f.machine);
  const otherCheckout = join(f.workspace, "other-checkout"); mkdirSync(otherCheckout);
  for (const checkout of [f.workspace, otherCheckout]) {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(checkout, name));
  }
  let machine = f.machine, app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  let origin = "", port = 0, spawns = 0;
  const openClient = () => createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    return fetch(`${origin}${new URL(url).pathname}`, { ...init, headers: { ...init?.headers, origin } });
  } });
  let previousClient: ReturnType<typeof openClient> | undefined;
  const trace = (step: string) => {
    const selected = machine.readProfileRegistry();
    assert.equal(selected.activeProfileId, profileId, step);
  };
  try {
    const database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock, credentials: boundProfileCredentials(f.admission) });
    try {
      database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
        const workflow = "person-lookup", now = clock.now().toISOString();
        assert.equal(workerPools.plan({ workflow, desiredWorkers: 1, expectedVersion: 0, requestedBy: "local-operator", now }).state, "applied");
        workerSlots.allocate({ workflow, poolIndex: 1, now });
      });
    } finally { database.close(); }
    while (registry.read().sessionGeneration < 8) registry.advanceSession(profileId);
    trace("initial signed-in generation 8");
    machine.release();
    for (const [index, repoRoot] of [f.workspace, otherCheckout, f.workspace].entries()) {
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
      trace(`startup preparation ${index + 1}`);
      app = await composeDashboardApplication({ admission: machine, lifetimeLock: f.lifetime, repoRoot, isolation: rebuildRuntimeIsolation,
        backendPortOverride: port, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
        workerProcess: { spawn() { spawns += 1; throw new Error("restart trace must not spawn a worker"); } } });
      port = app.port; origin = `http://127.0.0.1:${port}`;
      trace(`start ${index + 1}`);
      if (previousClient !== undefined) {
        assert.deepEqual(await previousClient.readProfileSession(), { state: "signed-out", signUpRequired: false });
      }
      const client = openClient();
      assert.equal((await client.readProfileSession()).state, "active");
      previousClient = client;
      await client.bootstrap();
      assert.equal(spawns, 0);
      trace(`resumed without password ${index + 1}`);
      trace(`before stop ${index + 1}`);
      await app.stop(); app = undefined;
      machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
      trace(`clean Ctrl+C stop ${index + 1}`);
      machine.release();
    }
  } finally { await app?.stop(); await f.close(); }
});

it("erases the session across browser replacement and real restarts", async () => {
  const mode = "exclusive";
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-04T12:00:00Z"));
  const otherCheckout = join(f.workspace, "other-checkout"); mkdirSync(otherCheckout);
  for (const checkout of [f.workspace, otherCheckout]) {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(checkout, name));
  }
  let repoRoot = f.workspace;
  let machine = f.machine, app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  let origin = "", port = 0, credential: string | undefined, spawns = 0;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    if (credential === undefined) headers.delete("x-relay-session");
    const { pathname } = new URL(url);
    const response = await fetch(`${origin}${pathname}`, { ...init, headers });
    if (pathname === "/api/v1/profile/delete-account") assert.equal(response.status, 200);
    const next = response.headers.get("x-relay-session"); if (next !== null) credential = next;
    return response;
  } });
  const start = async () => {
    const running = await composeDashboardApplication({ admission: machine, lifetimeLock: f.lifetime, repoRoot, isolation: rebuildRuntimeIsolation,
      backendPortOverride: port, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn() { spawns++; throw new Error("planning must not spawn a worker"); } } });
    port = running.port; origin = `http://127.0.0.1:${port}`;
    return running;
  };
  try {
    app = await start();
    const first = await client.readProfileSession();
    assert.equal(first.state, "active"); if (first.state !== "active") throw new Error("actual initial sign-in required");
    await client.bootstrap(); assert.ok(credential); const oldCredential = credential;
    credential = undefined;
    await assert.rejects(client.bootstrap());
    assert.deepEqual(await client.readProfileSession(), first);
    await client.bootstrap();
    await app?.stop(); app = undefined;
    machine = acquireEntrypointAdmission(f.workspace, mode, f.lifetime);
    repoRoot = otherCheckout;
    app = await start();
    credential = undefined;
    await assert.rejects(client.bootstrap());
    const resumed = await client.readProfileSession();
    assert.equal(resumed.state, "active"); if (resumed.state !== "active") throw new Error("current resume authority required");
    assert.equal(resumed.profileId, first.profileId); assert.ok(resumed.epoch > first.epoch); assert.notEqual(credential, oldCredential);
    await client.bootstrap();
    for (const rejectedCredential of [oldCredential, "foreign"]) {
      const response = await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": rejectedCredential } });
      assert.equal(response.status, 401); assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    }
    for (const input of [
      { workflowId: "person-lookup", submissions: [{ emplId: "10873698" }], dryRun: false },
      { workflowId: "separations", submissions: [{ documentNumber: "4510" }], dryRun: true },
    ]) assert.deepEqual((await client.submitStartPlan({ ...input, browserMode: "headless", captureBrowserScreenshots: false })).refused, []);
    assert.equal(spawns, 0);
    await app?.stop(); app = undefined;
    machine = acquireEntrypointAdmission(f.workspace, mode, f.lifetime);
    repoRoot = f.workspace;
    app = await start(); credential = undefined;
    const final = await client.readProfileSession();
    assert.equal(final.state, "active"); if (final.state !== "active") throw new Error("final resume required");
    await client.bootstrap();
    assert.ok(credential); const browserA = credential;
    credential = undefined;
    assert.deepEqual(await client.readProfileSession(), final);
    assert.ok(credential); const browserB = credential;
    const browsers = [browserA, browserB];
    assert.deepEqual(await Promise.all(browsers.map(async browserCredential =>
      (await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": browserCredential } })).status)), [200, 200]);
    const foreign = await fetch(`${origin}/api/v1/profile/delete-account`, { method: "POST", headers: { origin: "https://foreign.invalid", "content-type": "application/json" }, body: "{}" });
    assert.equal(foreign.status, 403); assert.equal(foreign.headers.get("x-relay-session"), null);
    assert.equal(machine.readProfileRegistry().activeProfileId, final.profileId);
    using census = vi.spyOn(profileProcessQuery, "spawnSync");
    const ended = await client.deleteProfileAccount({ confirmed: true, expectedProfileId: final.profileId, expectedEpoch: final.epoch });
    assert.equal(ended.state, "signed-out", JSON.stringify(ended));
    assert.deepEqual(ended, { state: "signed-out", signUpRequired: true });
    assert.equal(machine.readProfileRegistry().activeProfileId, null);
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
    assert.deepEqual([...new Set(census.mock.calls.map(([command]) => command))], ["/bin/ps", "/usr/sbin/lsof"]);
    const local = readLocalDebugLog(machine.stateRoot); assert.equal(local.state, "present");
    if (local.state !== "present") throw new Error("logout transition evidence required");
    const changes = local.records.flatMap(record => {
      if (record.payload.kind !== "debug" || record.payload.event.code !== "PROFILE_SELECTION_CHANGED") return [];
      assert.ok(record.payload.event.message);
      return [{ phase: record.payload.event.phase, ...ProfileSelectionChangeSchema.parse(JSON.parse(record.payload.event.message)) }];
    });
    assert.deepEqual(changes, ["started", "settled"].map(phase => ({ phase, reason: "profile-logout-requested",
      caller: "src/backend/profiles/session-logout.ts:beginErasure", oldGeneration: final.epoch, newGeneration: final.epoch + 1 })));
    assert.equal(JSON.stringify(changes).includes(final.profileId), false);
    assert.deepEqual(await Promise.all(browsers.map(async browserCredential =>
      (await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": browserCredential } })).status)), [401, 401]);
    const fresh = await client.readProfileSession();
    assert.ok(fresh.state === "active" && fresh.profileId !== final.profileId && fresh.duoState === "not-set-up");
    assert.deepEqual(await client.readProfileSession(), fresh);
    await client.bootstrap();
  } finally { await app?.stop(); await f.close(); }
});

it("starts a fresh workspace after verified erase of a cold-opened workspace", async () => {
  const f = await publicProfileShellFixture();
  const app = await composeDashboardApplication({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.root, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const origin = `http://127.0.0.1:${String(app.port)}`;
  const read = () => fetch(origin + "/api/v1/profile/state", { headers: { connection: "close" } });
  try {
    const first = await read();
    const state = PublicProfileStateSchema.parse(await first.json());
    assert.ok(state.state === "active", JSON.stringify(state));
    const session = first.headers.get("x-relay-session");
    assert.ok(session);
    using census = vi.spyOn(profileProcessQuery, "spawnSync");
    const erased = await fetch(origin + "/api/v1/profile/delete-account", { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": session },
      body: JSON.stringify({ confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch }) });
    assert.deepEqual(await erased.json(), { state: "signed-out", signUpRequired: true });
    assert.deepEqual([...new Set(census.mock.calls.map(([command]) => command))], ["/bin/ps", "/usr/sbin/lsof"]);
    assert.equal(f.machine.readProfileRegistry().profiles.length, 0);
    assert.equal((await fetch(origin + "/api/v1/bootstrap", { headers: { "x-relay-session": session } })).status, 401);
    const next = PublicProfileStateSchema.parse(await (await read()).json());
    assert.ok(next.state === "active" && next.profileId !== state.profileId);
    assert.equal(next.duoState, "not-set-up");
    assert.equal(f.machine.readProfileRegistry().profiles.length, 1);
  } finally {
    await app.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("converts a populated stopped marker 10 with native census before shared admission", async () => {
  const world = await createProfileSessionWorld();
  const workspace = world.machine.readInstallationContext()?.workspace;
  const previous = world.machine.lifetime;
  assert.ok(workspace && previous instanceof RuntimeLifetimeLock);
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const session = world.open();
  try {
    await world.signUp(session, { ...BOUND_FIXTURE_SIGN_IN, firstName: "Test", lastName: "Person", createdAt: fields.at });
  } finally {
    await session.close();
    world.machine.release();
  }
  const store = stoppedLoginStore(world.machineRoot, workspace);
  assert.deepEqual(JSON.parse(readFileSync(store.marker, "utf8")), { schemaVersion: 10 });
  assert.throws(() => acquireEntrypointAdmission(workspace, "shared", previous), /profile-control-upgrade-required/u);
  await previous.close();
  const lock = await runtimeLifetimeLock();
  using census = vi.spyOn(profileProcessQuery, "spawnSync");
  const stopped = await RuntimeAdmission.issue.convertStoppedMachineControl(workspace, lock, { convertPredecessor: true });
  stopped.release();
  assert.deepEqual([...new Set(census.mock.calls.map(([command]) => command))], ["/bin/ps", "/usr/sbin/lsof"]);
  const shared = acquireEntrypointAdmission(workspace, "shared", lock);
  try {
    assert.deepEqual(shared.readProfileRegistry(), store.current);
    assert.deepEqual(JSON.parse(readFileSync(store.marker, "utf8")), { schemaVersion: 11 });
  } finally { shared.release(); }
});

it("joins two workspace opens fired at once after a restart, so neither page is told to wait for another profile", async () => {
  const f = await createBoundProfileFixture({ sharedMachine: true }), clock = manualClock(new Date("2026-11-04T12:00:00Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  let machine = f.machine, app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, origin = "", port = 0;
  const start = async () => {
    const running = await composeDashboardApplication({ admission: machine, lifetimeLock: f.lifetime, repoRoot: f.workspace, isolation: rebuildRuntimeIsolation,
      backendPortOverride: port, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn() { throw new Error("resume must not spawn a worker"); } } });
    port = running.port; origin = `http://127.0.0.1:${port}`;
    return running;
  };
  const open = () => fetch(`${origin}/api/v1/profile/state`);
  try {
    app = await start();
    const enrolled = await open();
    assert.equal(PublicProfileStateSchema.parse(await enrolled.json()).state, "active");
    assert.equal(enrolled.headers.has("x-relay-resume"), false);
    await app.stop(); app = undefined;
    machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
    app = await start();
    const responses = await Promise.all([open(), open()]);
    const bodies = await Promise.all(responses.map(async response => PublicProfileStateSchema.parse(await response.json())));
    assert.deepEqual(responses.map(response => response.status), [200, 200], JSON.stringify(bodies));
    assert.deepEqual(bodies.map(body => body.state), ["active", "active"], JSON.stringify(bodies));
    assert.deepEqual(bodies[0], bodies[1]);
    const credentials = responses.map(response => response.headers.get("x-relay-session"));
    assert.ok(credentials[0]); assert.equal(credentials[0], credentials[1]);
    assert.equal((await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": credentials[0] ?? "" } })).status, 200);
  } finally { await app?.stop(); await f.close(); }
});
