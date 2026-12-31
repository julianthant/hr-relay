import { composeDashboardApplication, historicalDraft } from "../../../../support/helpers/backend/public-profile-shell.js";
import type { FetchLike } from "../../../../../src/dashboard/client/transport.js";
import { JSDOM } from "jsdom";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { seedHistoricalProfile } from "../../../../support/helpers/backend/historical-profile.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeDashboardApplication as composeApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { initializeRegisteredPersonStores } from "../../../../../src/backend/app/composition/startup-person-stores.js";
import { createProfileRegistry } from "../../../../../src/backend/profiles/registry.js";
import { NativeBrowserClosureUnprovedError } from "../../../../../src/backend/runtime/browser/native-browser.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import * as settingsMaintenance from "../../../../../src/backend/storage/maintenance/protected-settings-upgrade.js";
import { StoppedBrowserRootsV1Schema } from "../../../../../src/backend/storage/browser-root-contract.js";
import { profileProcessQuery } from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { FrontendBootstrapWireSchema } from "../../../../../src/models/dashboard/bootstrap.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../../src/models/config/protected-settings.js";
import { DuoReenrolStateSchema, PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createBoundProfileFixture, syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";
import { privateDraftFixture } from "../../../profiles/onboarding-recovery-fixture.js";

const at = "2026-11-04T12:00:00.000Z";
const login = { email: "fixture@ucsd.edu", password: "disposable-fixture-password" };
const statePath = "/api/v1/profile/state";

type HeaderValues = Record<string, string>;

const refusedHeaders: HeaderValues[] = [{ "x-relay-session": "active.foreign" }, { "sec-fetch-site": "cross-site" }];
const strangers: HeaderValues[] = [{}, { "x-relay-session": "active.foreign" }];
const staleSession = { state: "refused", code: "PROFILE_SESSION_STALE" };
const twoPeople = { state: "refused", code: "PROFILE_MULTIPLE_PEOPLE", message: "2 people are set up in this installation. Relay opens for only one." };

async function installation(sharedMachine = true, onboardingDuo?: ReturnType<typeof syntheticOnboardingDuo>) {
  const f = await createBoundProfileFixture(sharedMachine ? { sharedMachine: true } : {});
  const clock = manualClock(new Date(at));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  let machine = f.machine, app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, port = 0;
  const origin = () => `http://127.0.0.1:${String(port)}`;
  const get = (path: string, headers: HeaderValues = {}) => fetch(origin() + path, { headers: { connection: "close", ...headers } });
  const post = (path: string, body: unknown, headers: HeaderValues = {}) => fetch(`${origin()}/api/v1/profile/${path}`, { method: "POST",
    headers: { origin: origin(), "content-type": "application/json", connection: "close", ...headers }, body: JSON.stringify(body) });
  return {
    f, clock, get, post, origin,
    machine: () => machine,
    async read(headers: HeaderValues = {}) {
      const response = await get(statePath, headers);
      return { status: response.status, headers: response.headers, state: PublicProfileStateSchema.parse(await response.json()) };
    },
    async start() {
      app = await composeDashboardApplication({ admission: machine, lifetimeLock: f.lifetime, repoRoot: f.workspace, isolation: rebuildRuntimeIsolation,
        backendPortOverride: port, frontendPortOverride: 0, clock, ...(onboardingDuo && { onboardingDuo }), env: {},
        preflightRunnerFactory: healthyRuntimePreflightRunners, shutdownBackup: async () => {},
        workerProcess: { spawn() { throw new Error("opening must not spawn a worker"); } } });
      port = app.port;
    },
    async quit() {
      await app?.stop();
      app = undefined;
    },
    async prepare() {
      await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
      machine = acquireEntrypointAdmission(f.workspace, "shared", f.lifetime);
    },
    async close() {
      await app?.stop();
      await f.close();
    },
  };
}

async function addPerson(world: Awaited<ReturnType<typeof installation>>, email: string) {
  const { f } = world, registry = createProfileRegistry(f.machine);
  registry.advanceSession(null);
  await seedHistoricalProfile(f.machine, { email, password: login.password, firstName: "Other", lastName: "Fixture", createdAt: at }, "ready");
  registry.advanceSession(null);
}

it("opens the one ready person for a page without a credential, and again after a clean quit and restart", async () => {
  const world = await installation();
  try {
    const registry = () => world.machine().readProfileRegistry();
    const profileId = world.f.admission.profileBinding.profileId;
    for (let launch = 0; launch < 2; launch++) {
      const before = registry().sessionGeneration;
      await world.start();
      const [first, second] = await Promise.all([world.read(), world.read()]);
      assert.equal(first.status, 200);
      assert.ok(first.state.state === "active", JSON.stringify(first.state));
      assert.equal(first.state.profileId, profileId);
      assert.equal(first.state.epoch, before + 1);
      assert.deepEqual(second.state, first.state);
      assert.equal(registry().sessionGeneration, before + 1);
      assert.equal((await world.get("/api/v1/bootstrap")).status, 401);
      const session = first.headers.get("x-relay-session");
      assert.ok(session && !first.headers.has("x-relay-resume"));
      assert.equal((await world.get("/api/v1/bootstrap", { "x-relay-session": session })).status, 200);
      for (const headers of refusedHeaders) {
        assert.equal((await world.get("/api/v1/bootstrap", headers)).status, 401);
        assert.deepEqual((await world.read(headers)).state, { state: "signed-out", signUpRequired: false });
      }
      await world.quit();
      await world.prepare();
    }
  } finally { await world.close(); }
});

it("does not open the person for a cross-site read", async () => {
  const world = await installation();
  try {
    await world.start();
    const before = world.machine().readProfileRegistry();
    assert.deepEqual((await world.read({ "sec-fetch-site": "cross-site" })).state, { state: "signed-out", signUpRequired: false });
    assert.deepEqual(world.machine().readProfileRegistry(), before);
    assert.equal((await world.read()).state.state, "active");
  } finally { await world.close(); }
});

it("saves synthetic university credentials from Settings without a Relay identity or Duo approval", async () => {
  const f = await publicProfileShellFixture();
  const app = await composeDashboardApplication({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.root, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners, shutdownBackup: async () => {} });
  const origin = `http://127.0.0.1:${String(app.port)}`;
  try {
    const opened = await fetch(origin + statePath), session = opened.headers.get("x-relay-session");
    const before = PublicProfileStateSchema.parse(await opened.json());
    assert.ok(before.state === "active" && session);
    const bootstrap = await fetch(origin + "/api/v1/bootstrap", { headers: { "x-relay-session": session } });
    assert.equal(bootstrap.status, 200);
    const { actor } = FrontendBootstrapWireSchema.parse(await bootstrap.json());
    assert.deepEqual(actor, { id: "local-operator", label: "Local operator" });
    const saved = await fetch(origin + "/api/v1/commands", { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": session },
      body: JSON.stringify({ commandId: randomUUID(), requestedAt: new Date().toISOString(), requestedBy: actor.id,
        source: "settings-surface", family: "settings", type: "apply-protected-settings", target: { expectedRevision: 1 },
        payload: { protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(),
          entries: { ucpathUserId: { set: login.email }, ucpathPassword: { set: login.password } } } }) });
    assert.equal(saved.status, 200);
    assert.partialDeepStrictEqual(await saved.json(), { state: "applied" });
    const after = PublicProfileStateSchema.parse(await (await fetch(origin + statePath, { headers: { "x-relay-session": session } })).json());
    assert.deepEqual(after, { ...before, account: { ...before.account, ucpathUsername: login.email } });
  } finally {
    await app.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("opens a fresh workspace after authorized cancellation clears a cached draft refusal", async () => {
  const f = await publicProfileShellFixture();
  const app = await composeDashboardApplication({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.root, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const origin = `http://127.0.0.1:${String(app.port)}`;
  const post = (path: string, body: unknown, headers: HeaderValues = {}) => fetch(origin + "/api/v1/profile/" + path, {
    method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const read = async () => PublicProfileStateSchema.parse(await (await fetch(origin + statePath)).json());
  try {
    const { draft, credential } = historicalDraft(origin);
    const before = f.machine.readProfileRegistry();
    const operations = f.machine.machine.readProfileOperations();
    const refusal = { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" };
    assert.deepEqual(await read(), refusal);
    assert.equal((await post("onboarding/cancel", { operationId: draft.operationId })).status, 409);
    assert.deepEqual(await read(), refusal);
    assert.deepEqual(f.machine.readProfileRegistry(), before);
    assert.deepEqual(f.machine.machine.readProfileOperations(), operations);
    const cancelled = await post("onboarding/cancel", { operationId: draft.operationId }, { "x-relay-session": credential });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { state: "signed-out" });
    assert.deepEqual(f.machine.machine.readProfileOperations(), []);
    const opened = await read();
    assert.ok(opened.state === "active" && opened.profileId !== draft.profileId);
    assert.ok(opened.account);
    assert.deepEqual(Object.keys(opened.account), []);
    assert.equal(f.machine.readProfileRegistry().profiles.length, 1);
  } finally {
    await app.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("refuses dashboard startup when a legacy draft lacks owned browser cleanup evidence", async () => {
  const f = await privateDraftFixture();
  const { machineRoot, draft } = f;
  let machine: ReturnType<typeof acquireEntrypointAdmission> | undefined;
  let app: Awaited<ReturnType<typeof composeApplication>> | undefined;
  try {
    const paths = [
      join(machineRoot, "machine", "operations", `${draft.operationId}.json`),
      join(machineRoot, "machine", "credential-keys", `${draft.profileId}.json`),
      join(machineRoot, "profiles", draft.profileId, "credentials", "protected.json"),
      join(machineRoot, "profiles", draft.profileId, "state.db"),
    ];
    await f.profile.logout.close();
    f.machine.release();
    const before = paths.map(path => readFileSync(path));

    await initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null });
    assert.deepEqual(paths.map(path => readFileSync(path)), before);
    const admitted = acquireEntrypointAdmission(f.root, "exclusive", f.lifetime);
    machine = admitted;
    await assert.rejects(async () => {
      app = await composeApplication({ admission: admitted, lifetimeLock: f.lifetime, repoRoot: f.root,
        isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {} });
    }, (error: unknown) => {
      assert.ok(error instanceof NativeBrowserClosureUnprovedError);
      assert.equal(error.code, "BROWSER_CLOSURE_UNPROVED");
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "abandoned-onboarding-browser-missing-without-owned-cleanup");
      return true;
    });
    assert.deepEqual(paths.map(path => readFileSync(path)), before);
    assert.equal(existsSync(join(machineRoot, "machine", "credential-operations", `${draft.profileId}.json`)), false);
    const registry = admitted.readProfileRegistry();
    assert.deepEqual(registry.profiles, []);
    assert.equal(registry.activeProfileId, null);
  } finally {
    try { await app?.stop(); }
    finally {
      machine?.release();
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

it("opens one empty workspace for concurrent cold reads and refuses erase without native census", async () => {
  const f = await publicProfileShellFixture();
  const app = await composeDashboardApplication({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.root, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const origin = `http://127.0.0.1:${String(app.port)}`;
  const read = () => fetch(origin + statePath, { headers: { connection: "close" } });
  try {
    const [first, second] = await Promise.all([read(), read()]);
    const state = PublicProfileStateSchema.parse(await first.json());
    assert.ok(state.state === "active", JSON.stringify(state));
    assert.equal(state.duoState, "not-set-up");
    assert.ok(state.account);
    assert.deepEqual(Object.keys(state.account), []);
    assert.deepEqual(await second.json(), state);
    assert.equal(f.machine.readProfileRegistry().profiles.length, 1);
    const session = first.headers.get("x-relay-session");
    assert.ok(session);
    if (process.platform === "darwin") return;
    using census = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementation(() => {
      throw new Error("unsupported platform must refuse before querying processes");
    });
    const erased = await fetch(origin + "/api/v1/profile/delete-account", { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": session },
      body: JSON.stringify({ confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch }) });
    assert.deepEqual(await erased.json(), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
    assert.equal(f.machine.readProfileRegistry().profiles[0]?.profileId, state.profileId);
    assert.equal(f.machine.readProfileRegistry().activeProfileId, state.profileId);
    assert.equal(existsSync(join(f.root, ".tracker", "control", "account-deletion.json")), false);
    assert.equal(census.mock.calls.length, 0);
  } finally {
    await app.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("refuses to open when more than one ready person is registered and names the count", async () => {
  const world = await installation();
  const open = vi.spyOn(AuthorityDatabase, "open"), openObserved = vi.spyOn(AuthorityDatabase, "openObserved");
  try {
    await addPerson(world, "other@ucsd.edu");
    await world.start();
    const before = world.machine().readProfileRegistry();
    open.mockClear();
    openObserved.mockClear();
    for (let read = 0; read < 2; read++) {
      const refused = await world.read();
      assert.equal(refused.status, 200);
      assert.deepEqual(refused.state, twoPeople);
      assert.equal(refused.headers.has("x-relay-session"), false);
    }
    assert.deepEqual([open.mock.calls.length, openObserved.mock.calls.length], [0, 0]);
    assert.deepEqual(world.machine().readProfileRegistry(), before);
    assert.equal((await world.get("/api/v1/bootstrap")).status, 401);
  } finally {
    vi.restoreAllMocks();
    await world.close();
  }
});

it("refuses a fresh page with the count even after a retired sign-in request", async () => {
  const world = await installation();
  const refusesFreshPage = async () => {
    const fresh = await world.read();
    assert.deepEqual([fresh.status, fresh.state], [200, twoPeople]);
    assert.equal(fresh.headers.has("x-relay-session") || fresh.headers.has("x-relay-resume"), false);
    assert.equal((await world.get("/api/v1/bootstrap")).status, 401);
  };
  try {
    await addPerson(world, "other@ucsd.edu");
    await world.start();
    await refusesFreshPage();
    assert.deepEqual(await (await world.post("sign-in", login)).json(), staleSession);
    await refusesFreshPage();
  } finally { await world.close(); }
});

it("keeps the startup refusal of a held person on every read", async () => {
  const world = await installation();
  const failure = vi.spyOn(settingsMaintenance, "upgradeProtectedSettings").mockRejectedValueOnce(new Error("synthetic conversion failure"));
  try {
    world.f.machine.release();
    await world.prepare();
    await world.start();
    const before = world.machine().readProfileRegistry();
    for (let read = 0; read < 2; read++) {
      const held = await world.read();
      assert.deepEqual([held.status, held.state], [409, { state: "refused", code: "PROFILE_STARTUP_CONVERSION_REFUSED" }]);
    }
    assert.deepEqual(world.machine().readProfileRegistry(), before);
  } finally {
    failure.mockRestore();
    await world.close();
  }
});

function setupTab(baseUrl: string, credential: string) {
  const { window } = new JSDOM("", { url: baseUrl });
  Object.defineProperty(window.navigator, "locks", { value: { request: (_key: string, run: () => unknown) => run() } });
  window.sessionStorage.setItem("relay.profile.draft", credential);
  return {
    window,
    reload: (fetchImpl: FetchLike) => {
      vi.stubGlobal("window", window);
      try { return createDashboardClient({ baseUrl, fetchImpl }); }
      finally { vi.unstubAllGlobals(); }
    },
  };
}

it.each(["received", "lost"])("opens the mounted workspace on same-tab reload after a %s Finish reply", async reply => {
  const f = await publicProfileShellFixture();
  const app = await composeDashboardApplication({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.root, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const baseUrl = `http://127.0.0.1:${app.port}`;
  try {
    const { credential, draft } = await readyPublicSignUp(baseUrl, "confirmed", null);
    const { window, reload } = setupTab(baseUrl, credential);
    const calls: string[] = [];
    let published = false;
    const clientForTab = () => reload(async (url, init) => {
      const path = new URL(url).pathname;
      const header = new Headers(init?.headers).get("x-relay-session");
      calls.push(path === statePath ? header === null ? "open" : "draft" : path);
      const response = await fetch(url, init);
      if (init?.method === "POST" && reply === "lost") {
        published = PublicProfileStateSchema.parse(await response.json()).state === "active";
        throw new Error("lost Finish reply");
      }
      return response;
    });
    const client = clientForTab();
    try {
      assert.equal((await client.readProfileSession()).state, "onboarding");
      assert.equal(window.sessionStorage.getItem("relay.profile.draft"), credential);
      const finish = client.completeProfileOnboarding({ operationId: draft.operationId });
      if (reply === "lost") {
        await assert.rejects(finish);
        assert.equal(published, true);
      } else assert.equal((await finish).state, "active");
      assert.equal(window.sessionStorage.getItem("relay.profile.draft"), reply === "lost" ? credential : null);
      assert.equal((await clientForTab().readProfileSession()).state, "active");
      assert.equal(window.sessionStorage.getItem("relay.profile.draft"), null);
      assert.deepEqual(calls, ["draft", "/api/v1/profile/onboarding/complete", ...(reply === "lost" ? ["draft"] : []), "open"]);
    } finally { window.close(); }
  } finally {
    await app.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it.each(["signed-out", "multiple", "startup", "transport"])("preserves the %s outcome of one state read after draft rejection", async outcome => {
  const { window, reload } = setupTab("http://127.0.0.1", "fixture-draft");
  const signedOut = { state: "signed-out", signUpRequired: false };
  const result = outcome === "multiple" ? twoPeople : outcome === "startup" ? { state: "error", code: "INTERNAL_FAILURE" } : signedOut;
  const requests: (string | null)[] = [];
  try {
    window.localStorage.setItem("relay.profile.resume", "fixture-proof");
    const client = reload(async (url, init) => {
      assert.equal(new URL(url).pathname, statePath);
      requests.push(new Headers(init?.headers).get("x-relay-session"));
      if (requests.length === 1) return Response.json(signedOut);
      if (outcome === "transport") throw new TypeError("state unavailable");
      return Response.json(result, { status: outcome === "startup" ? 500 : 200 });
    });
    if (outcome === "transport") await assert.rejects(client.readProfileSession());
    else assert.deepEqual(await client.readProfileSession(), result);
    assert.deepEqual(requests, ["fixture-draft", null]);
    assert.equal(window.localStorage.getItem("relay.profile.resume"), "fixture-proof");
  } finally { window.close(); }
});

it("treats every removed login route as unknown and requires current authority for erasure", async () => {
  const world = await installation(false);
  try {
    await world.start();
    const { state, headers } = await world.read();
    assert.ok(state.state === "active");
    const session = headers.get("x-relay-session");
    assert.ok(session);
    const before = world.machine().readProfileRegistry();
    for (const route of ["sign-up", "sign-in", "resume", "logout", "account/password", "account/username"]) {
      const response = await world.post(route, {}, { "x-relay-session": session });
      assert.deepEqual([response.status, await response.json()], [401, staleSession]);
    }
    const confirmation = { confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch };
    for (const stranger of strangers) assert.deepEqual(await (await world.post("delete-account", confirmation, stranger)).json(), staleSession);
    const current = { "x-relay-session": session };
    assert.deepEqual(await (await world.post("delete-account", { ...confirmation, expectedEpoch: state.epoch + 1 }, current)).json(), staleSession);
    assert.deepEqual(world.machine().readProfileRegistry(), before);
    if (process.platform === "darwin") return;
    using census = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementation(() => {
      throw new Error("unsupported platform must refuse before querying processes");
    });
    const erased = await world.post("delete-account", confirmation, current);
    assert.deepEqual([erased.status, await erased.json()], [409, { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" }]);
    assert.equal(world.machine().readProfileRegistry().profiles[0]?.profileId, state.profileId);
    assert.deepEqual(world.machine().readProfileRegistry(), before);
    assert.equal(census.mock.calls.length, 0);
  } finally { await world.close(); }
});

it("refuses Erase for a shared archive before changing the session or setup", async () => {
  const world = await installation(false, syntheticOnboardingDuo());
  try {
    await world.start();
    const { state, headers } = await world.read();
    assert.ok(state.state === "active");
    const session = headers.get("x-relay-session");
    assert.ok(session);
    const current = { "x-relay-session": session };
    const opened = await world.post("duo/reenrol/begin", {}, current);
    assert.equal(opened.status, 200);
    const setup = DuoReenrolStateSchema.parse(await opened.json());
    const registry = world.machine().readProfileRegistry();
    const operations = world.machine().machine.readProfileOperations();
    const control = join(world.f.workspace, ".tracker", "control");
    const archives = join(control, "browser-root-upgrades");
    mkdirSync(archives, { mode: 0o700 });
    const archive = join(archives, `${randomUUID()}.before.json`);
    const document = StoppedBrowserRootsV1Schema.parse({
      schemaVersion: 1, installationId: world.f.admission.profileBinding.installationId, revision: 1, nextGeneration: 3,
      roots: [state.profileId, randomUUID()].map((profileId, index) => {
        const profileRoot = `profiles/${profileId}/browsers`;
        return { profileId, profileRoot, directory: `${profileRoot}/commands/sharepoint`, sessionGeneration: state.epoch,
          owner: { kind: "command", commandId: randomUUID(), requestDigest: "a".repeat(64), system: "sharepoint" },
          credentialFingerprint: null, launch: { launchId: randomUUID(), generation: index + 1, state: "closed" } };
      }),
    });
    const bytes = JSON.stringify(document);
    writeFileSync(archive, bytes, { mode: 0o600 });
    const confirmation = { confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch };
    const erased = await world.post("delete-account", confirmation, current);
    const result: unknown = await erased.json();
    assert.deepEqual(readdirSync(control).filter(name => name.startsWith("account-deletion")), [], JSON.stringify(result));
    assert.deepEqual([erased.status, result], [409, { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" }]);
    assert.deepEqual(world.machine().readProfileRegistry(), registry);
    assert.deepEqual(world.machine().machine.readProfileOperations(), operations);
    assert.equal(readFileSync(archive, "utf8"), bytes);
    assert.deepEqual((await world.read(current)).state, state);
    const retained = await world.post("duo/reenrol/read", { operationId: setup.operationId }, current);
    assert.deepEqual([retained.status, await retained.json()], [200, setup]);
  } finally { await world.close(); }
});
