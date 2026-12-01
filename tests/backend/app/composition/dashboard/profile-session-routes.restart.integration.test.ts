import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/profile-session-routes.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { createProfileSessionWorld, selectUnupgradedProfile } from "../../../../support/helpers/backend/profile-session-world.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createProfileSession } from "../../../../../src/backend/profiles/profile-session.js";
import { createProfileRegistry } from "../../../../../src/backend/profiles/registry.js";
import { initializeRegisteredPersonStores } from "../../../../../src/backend/app/composition/storage-compose.js";
import { ProfileSessionLogUnavailableError, readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { ProfileSelectionChangeSchema } from "../../../../../src/models/profiles/profile.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { createCredentialStore } from "../../../../../src/backend/storage/configuration/credential-store.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema, type ProtectedSettingsApplyInput } from "../../../../../src/models/config/protected-settings.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";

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

for (const mode of ["signin", "resume"] as const) for (const fault of ["username", "password", "missing", "read", "closure"] as const) {
  it(`keeps the selected profile after ${mode} fails at ${fault}, without admitting refused custody`, async () => {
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
      const profileId = fault === "read" || fault === "closure"
        ? (await f.signUp(f.open(), signup)).profileId
        : await selectUnupgradedProfile(f, signup);
      const save = (entries: ProtectedSettingsApplyInput["entries"]) => {
        const owner = f.machine.admitProfile(profileId);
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
      const attempt = () => mode === "signin" ? session.signIn(fields) : session.resumeSignedInProfile({ at: fields.at });
      if (fault === "read" || fault === "closure") assert.throws(attempt, error => error === injected);
      else assert.equal(attempt().state, "refused");
      assert.equal(f.machine.readProfileRegistry().activeProfileId, profileId);
      assert.deepEqual(session.logoutOperations(), []);
      if (fault === "closure") {
        assert.equal(closures, 0, "unproved credential custody must remain held");
        return;
      }
      failing = false;
      save({ ucpathUserId: { set: fields.email }, ucpathPassword: { set: fields.password } });
      assert.equal(session.resumeSignedInProfile({ at: fields.at }).state, "active");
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
    for (const attempt of [() => session.signIn(fields), () => session.resumeSignedInProfile({ at: fields.at })]) {
      assert.equal(attempt().state, "refused");
      assert.deepEqual(f.machine.readProfileRegistry(), before);
    }
    closed = true;
    assert.equal(session.resumeSignedInProfile({ at: fields.at }).state, "active");
  } finally { session.close(); await f.close(); }
});

it("keeps the saved session through wrong passwords, unknown usernames and loss of process-local tokens", async () => {
  const f = await createBoundProfileFixture(), before = f.machine.readProfileRegistry();
  const lost = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine });
  const restarted = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine });
  try {
    for (const credentials of [{ ...fields, password: "wrong-fixture-password" }, { ...fields, email: "unknown@ucsd.edu" }]) {
      assert.equal(lost.signIn(credentials).state, "refused");
      assert.deepEqual(f.machine.readProfileRegistry(), before);
    }
    assert.equal(restarted.resumeSignedInProfile({ at: fields.at }).state, "active");
    assert.equal(f.machine.readProfileRegistry().activeProfileId, before.activeProfileId);
  } finally { restarted.close(); lost.close(); await f.close(); }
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
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    return fetch(`${origin}${new URL(url).pathname}`, { ...init, headers: { ...init?.headers, origin } });
  } });
  const trace = (step: string) => {
    const selected = machine.readProfileRegistry();
    process.stdout.write(`SESSION_TRACE ${JSON.stringify({ step, generation: selected.sessionGeneration, activeProfileId: selected.activeProfileId })}\n`);
    assert.equal(selected.activeProfileId, profileId, step);
  };
  try {
    const database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, clock,
      undefined, undefined, undefined, boundProfileCredentials(f.admission));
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
      if (index === 0) {
        assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false });
        assert.deepEqual(await client.resumeProfile(), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
        assert.equal((await client.signInProfile({ email: fields.email, password: fields.password })).state, "active");
      } else {
        assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false, resumable: true });
        assert.equal((await client.resumeProfile()).state, "active");
      }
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

it("starts a worker for a same-day unclaimed run after a dashboard restart", async () => {
  const f = await createBoundProfileFixture({ sharedMachine: true }), clock = manualClock(new Date(fields.at));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  let machine = f.machine, app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, origin = "";
  const children: ScriptedWorkerChild[] = [];
  const spawn = scriptedWorkerSpawner(children);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: (url, init) =>
    fetch(`${origin}${new URL(url).pathname}`, { ...init, headers: { ...init?.headers, origin } }) });
  const start = async () => {
    const running = await composeDashboardApplication({ admission: machine, lifetimeLock: f.lifetime, repoRoot: f.workspace,
      isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, clock, env: {},
      preflightRunnerFactory: healthyRuntimePreflightRunners, workerProcess: { spawn } });
    origin = `http://127.0.0.1:${running.port}`;
    return running;
  };
  const standing = (runId: string) => {
    const database = new DatabaseSync(f.path, { readOnly: true });
    try { return database.prepare("SELECT state, claim_generation FROM runs WHERE id = ?").get(runId); }
    finally { database.close(); }
  };
  try {
    app = await start();
    assert.equal((await client.signInProfile({ email: fields.email, password: fields.password })).state, "active");
    assert.equal(children.length, 0);
    const plan = await client.submitStartPlan({ workflowId: "person-lookup", submissions: [{ emplId: "10873698" }], dryRun: true });
    assert.deepEqual(plan.refused, []);
    const accepted = await client.executeCommand({ commandId: randomUUID(), requestedAt: fields.at, requestedBy: "local-operator", source: "run-start",
      family: "start", type: "start-run", target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
      payload: plan.fingerprints });
    assert.ok(accepted.state === "applied");
    const queued = accepted.affectedTargets.find(target => target.family === "run");
    assert.ok(queued?.family === "run");
    await vi.waitFor(() => { assert.equal(children.length, 1); });
    await app.stop(); app = undefined;
    assert.ok(children[0]?.exited);
    const before = standing(queued.runId);
    assert.equal(before?.state, "queued");
    assert.equal(before.claim_generation, 0);

    machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
    app = await start();
    assert.equal((await client.resumeProfile()).state, "active");
    await vi.waitFor(() => { assert.equal(children.length, 2); });
    assert.equal(children[1]?.workerId, children[0]?.workerId);
    assert.deepEqual(standing(queued.runId), before);
  } finally { await app?.stop(); await f.close(); }
});

it.each(["logout", "delete-account"] as const)("only explicit %s ends a session across browser replacement and real restarts", async ending => {
  const mode = ending === "delete-account" ? "exclusive" : "shared";
  const f = await createBoundProfileFixture(mode === "shared" ? { sharedMachine: true } : {}), clock = manualClock(new Date("2026-11-04T12:00:00Z"));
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
    const response = await fetch(`${origin}${new URL(url).pathname}`, { ...init, headers });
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
    const first = await client.signInProfile({ email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    assert.equal(first.state, "active"); if (first.state !== "active") throw new Error("actual initial sign-in required");
    await client.bootstrap(); assert.ok(credential); const oldCredential = credential;
    credential = undefined;
    await assert.rejects(client.bootstrap());
    assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false, resumable: true });
    assert.deepEqual(await client.resumeProfile(), first);
    await client.bootstrap();
    await app?.stop(); app = undefined;
    machine = acquireEntrypointAdmission(f.workspace, mode, f.lifetime);
    repoRoot = otherCheckout;
    app = await start();
    credential = undefined;
    await assert.rejects(client.bootstrap());
    assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false, resumable: true });
    const resumed = await client.resumeProfile();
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
    assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false, resumable: true });
    const final = await client.resumeProfile();
    assert.equal(final.state, "active"); if (final.state !== "active") throw new Error("final resume required");
    await client.bootstrap();
    assert.ok(credential); const browserA = credential;
    credential = undefined;
    assert.deepEqual(await client.readProfileSession(), { state: "signed-out", signUpRequired: false, resumable: true });
    assert.deepEqual(await client.resumeProfile(), final);
    assert.ok(credential); const browserB = credential;
    const browsers = [browserA, browserB];
    assert.deepEqual(await Promise.all(browsers.map(async browserCredential =>
      (await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": browserCredential } })).status)), [200, 200]);
    const foreign = await fetch(`${origin}/api/v1/profile/resume`, { method: "POST", headers: { origin: "https://foreign.invalid", "content-type": "application/json" }, body: "{}" });
    assert.equal(foreign.status, 403); assert.equal(foreign.headers.get("x-relay-session"), null);
    assert.equal(machine.readProfileRegistry().activeProfileId, final.profileId);
    const ended = await (ending === "logout" ? client.logOutProfile()
      : client.deleteProfileAccount({ confirmed: true, expectedProfileId: final.profileId, expectedEpoch: final.epoch }));
    assert.equal(ended.state, "signed-out", JSON.stringify(ended));
    assert.equal(machine.readProfileRegistry().activeProfileId, null);
    const local = readLocalDebugLog(machine.stateRoot); assert.equal(local.state, "present");
    if (local.state !== "present") throw new Error("logout transition evidence required");
    const changes = local.records.flatMap(record => {
      if (record.payload.kind !== "debug" || record.payload.event.code !== "PROFILE_SELECTION_CHANGED") return [];
      assert.ok(record.payload.event.message);
      return [{ phase: record.payload.event.phase, ...ProfileSelectionChangeSchema.parse(JSON.parse(record.payload.event.message)) }];
    });
    assert.deepEqual(changes, ["started", "settled"].map(phase => ({ phase, reason: "profile-logout-requested",
      caller: "src/backend/profiles/profile-session.ts:logOut", oldGeneration: final.epoch, newGeneration: final.epoch + 1 })));
    assert.equal(JSON.stringify(changes).includes(final.profileId), false);
    assert.deepEqual(await Promise.all(browsers.map(async browserCredential =>
      (await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": browserCredential } })).status)), [401, 401]);
    assert.equal((await client.readProfileSession()).state, "signed-out");
    assert.deepEqual(await client.resumeProfile(), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
    await assert.rejects(client.bootstrap());
  } finally { await app?.stop(); await f.close(); }
});

it("joins two resumes fired at once after a restart, so neither page is told to wait for another profile", async () => {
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
  const post = (path: string, body: unknown, proof?: string) => fetch(`${origin}${path}`, { method: "POST", headers: { origin, "content-type": "application/json", ...(proof === undefined ? {} : { "x-relay-resume": proof }) }, body: JSON.stringify(body) });
  try {
    app = await start();
    const enrolled = await post("/api/v1/profile/sign-in", { email: fields.email, password: fields.password });
    assert.equal(PublicProfileStateSchema.parse(await enrolled.json()).state, "active");
    const proof = enrolled.headers.get("x-relay-resume"); assert.ok(proof);
    await app.stop(); app = undefined;
    machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
    app = await start();
    const responses = await Promise.all([post("/api/v1/profile/resume", {}, proof), post("/api/v1/profile/resume", {}, proof)]);
    const bodies = await Promise.all(responses.map(async response => PublicProfileStateSchema.parse(await response.json())));
    assert.deepEqual(responses.map(response => response.status), [200, 200], JSON.stringify(bodies));
    assert.deepEqual(bodies.map(body => body.state), ["active", "active"], JSON.stringify(bodies));
    assert.deepEqual(bodies[0], bodies[1]);
    const credentials = responses.map(response => response.headers.get("x-relay-session"));
    assert.ok(credentials[0]); assert.equal(credentials[0], credentials[1]);
    assert.equal((await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": credentials[0] ?? "" } })).status, 200);
  } finally { await app?.stop(); await f.close(); }
});
