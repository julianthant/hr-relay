import { composeDashboardApplication, historicalDraft } from "../../../../support/helpers/backend/public-profile-shell.js";
import * as processClosure from "../../../../../src/backend/storage/maintenance/process-closure.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, it, vi } from "vitest";
import * as dashboardRunners from "../../../../../src/backend/app/preflight/dashboard-runners.js";
import * as httpServer from "../../../../../src/backend/transports/http/http-server.js";
import * as accounts from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { ProfileRegistryDocumentSchema } from "../../../../../src/models/profiles/profile.js";
import { ProfileSessionRefusedError } from "../../../../../src/backend/profiles/profile-errors.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture as fixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";
import { assertRuntimeLifetimeHeld } from "../../../../support/helpers/backend/runtime-lifetime.js";
import type { DashboardComposeInput } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";

vi.mock("../../../../../src/backend/app/preflight/dashboard-runners.js", { spy: true });
vi.mock("../../../../../src/backend/transports/http/http-server.js", { spy: true });
vi.mock("../../../../../src/backend/accounts/chatgpt-account-service.js", { spy: true });

beforeEach(async () => {
  const [originalRunners, originalHttp, originalAccounts] = await Promise.all([
    vi.importActual<typeof dashboardRunners>("../../../../../src/backend/app/preflight/dashboard-runners.js"),
    vi.importActual<typeof httpServer>("../../../../../src/backend/transports/http/http-server.js"),
    vi.importActual<typeof accounts>("../../../../../src/backend/accounts/chatgpt-account-service.js"),
  ]);
  vi.mocked(dashboardRunners.createDashboardPreflightRunners).mockReset().mockImplementation(originalRunners.createDashboardPreflightRunners);
  vi.mocked(dashboardRunners.createDashboardPreflight).mockReset().mockImplementation(originalRunners.createDashboardPreflight);
  vi.mocked(httpServer.startDashboardHttpServer).mockReset().mockImplementation(originalHttp.startDashboardHttpServer);
  vi.mocked(accounts.createChatGptAccountService).mockReset().mockImplementation(originalAccounts.createChatGptAccountService);
});

it("opens a blank workspace directly and runs local preflight once without identity or Duo setup", async () => {
  const f = await fixture(), onInitialPreflight = vi.fn(), onboardingDuo = syntheticOnboardingDuo();
  const start = vi.spyOn(onboardingDuo, "start");
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners, onInitialPreflight });
    const base = `http://127.0.0.1:${runtime.port}`;
    const before = f.machine.readProfileRegistry();
    assert.deepEqual(before.profiles, []);
    for (const path of ["sign-up", "unknown"]) {
      const response = await fetch(`${base}/api/v1/profile/${path}`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: "{}" });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
      assert.equal(response.headers.has("x-relay-session"), false);
    }
    assert.deepEqual(f.machine.readProfileRegistry(), before);
    assert.deepEqual(f.machine.machine.readProfileOperations(), []);
    assert.equal(onInitialPreflight.mock.calls.length, 0);
    const response = await fetch(base + "/api/v1/profile/state");
    assert.equal(response.status, 200);
    const active = PublicProfileStateSchema.parse(await response.json());
    assert.ok(active.state === "active");
    assert.deepEqual(active.account, {});
    assert.equal(active.duoState, "not-set-up");
    const credential = response.headers.get("x-relay-session");
    assert.ok(credential);
    const headers = { "x-relay-session": credential, origin: base };
    assert.deepEqual(await (await fetch(base + "/api/v1/profile/state", { headers })).json(), active);
    assert.equal((await fetch(base + "/api/v1/bootstrap", { headers })).status, 200);
    assert.equal(onInitialPreflight.mock.calls.length, 1);
    assert.equal(start.mock.calls.length, 0);
    const { profiles } = f.machine.readProfileRegistry();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.profileId, active.profileId);
    assert.equal(profiles[0]?.registration.workspace, true);
    assert.deepEqual(f.machine.machine.readProfileOperations(), []);
    for (const file of ["profile-verifiers.json", "profile-pepper"]) assert.equal(existsSync(join(f.machine.stateRoot, "machine", file)), false);
  } finally {
    await runtime?.stop();
    start.mockRestore();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("serves the original local startup report at Finish and replays it without checks or remote connection calls", async () => {
  const f = await fixture();
  const actualAccounts = await vi.importActual<typeof accounts>("../../../../../src/backend/accounts/chatgpt-account-service.js");
  const checkConnection = vi.fn(async () => { throw new Error("signup must not check ChatGPT remotely"); });
  vi.spyOn(accounts, "createChatGptAccountService").mockImplementation(input => ({ ...actualAccounts.createChatGptAccountService(input), checkConnection }));
  const reports: Parameters<NonNullable<DashboardComposeInput["onInitialPreflight"]>>[0][] = [];
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      onInitialPreflight: report => { reports.push(report); } });
    const base = `http://127.0.0.1:${runtime.port}`, ready = await readyPublicSignUp(base);
    assert.equal(reports.length, 0);
    const finished = await ready.finish(), active = PublicProfileStateSchema.parse(await finished.json());
    assert.equal(active.state, "active");
    if (active.state !== "active") throw new Error("active signup required");
    assert.deepEqual(active.firstRunCheck, { scope: "local-startup", profileId: active.profileId, epoch: active.epoch, state: "passed", report: reports[0] });
    assert.deepEqual(reports[0]?.requestedCapabilities, ["dashboard.serve"]);
    assert.equal(reports.length, 1); assert.equal(checkConnection.mock.calls.length, 0);
    const completion = f.machine.readProfileRegistry().profiles[0]?.registration.onboardingCompletion;
    const replay = await ready.finish();
    assert.equal(replay.status, finished.status); assert.deepEqual(await replay.json(), active);
    assert.equal(replay.headers.get("x-relay-session"), finished.headers.get("x-relay-session"));
    assert.equal(reports.length, 1); assert.equal(checkConnection.mock.calls.length, 0);
    assert.deepEqual(f.machine.readProfileRegistry().profiles[0]?.registration.onboardingCompletion, completion);
    const sessionCredential = finished.headers.get("x-relay-session") ?? undefined; assert.ok(sessionCredential);
    const ordinary = PublicProfileStateSchema.parse(await (await fetch(`${base}/api/v1/profile/state`, { headers: { "x-relay-session": sessionCredential } })).json());
    const row = f.machine.readProfileRegistry().profiles[0];
    assert.ok(row);
    assert.deepEqual(ordinary, { state: "active", profileId: active.profileId, epoch: active.epoch, duoState: active.duoState,
      account: { name: `${row.firstName} ${row.lastName}`, ucpathUsername: "fixture@ucsd.edu", initials: row.initials, timekeeper: row.timekeeperName, timekeeperInitials: row.timekeeperInitials } });
    const foreign = await ready.post("/api/v1/profile/onboarding/complete", { operationId: ready.draft.operationId }, "relay-profile-onboarding=foreign");
    assert.deepEqual(await foreign.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.equal(reports.length, 1);
    const proveUnused = processClosure.proveProfileRootsUnused;
    using _platform = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(roots => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      assert.ok(platform);
      try {
        Object.defineProperty(process, "platform", { value: "darwin" });
        proveUnused(roots);
      } finally { Object.defineProperty(process, "platform", platform); }
    });
    using _host = vi.spyOn(processClosure.profileProcessQuery, "supported").mockReturnValue(true);
    using _query = vi.spyOn(processClosure.profileProcessQuery, "spawnSync").mockImplementation(command => ({ pid: 0, output: [], stderr: "", status: 0, signal: null,
      stdout: command === "/bin/ps" ? " 1 synthetic-proof\n" : "p1\nfcwd\ntDIR\nn/synthetic-other-root\n" }));
    const erased = await ready.post("/api/v1/profile/delete-account", { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch }, sessionCredential);
    assert.equal(erased.status, 200);
    assert.deepEqual(await (await ready.finish()).json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
  } finally { await runtime?.stop(); vi.restoreAllMocks(); f.machine.release(); rmSync(f.root, { recursive: true, force: true }); }
});

it("a failed first-run check after Finish mounts the published profile and resumes it without a password", async () => {
  const f = await fixture();
  const actual = await vi.importActual<typeof dashboardRunners>("../../../../../src/backend/app/preflight/dashboard-runners.js");
  let probes = 0;
  const reports: Parameters<NonNullable<DashboardComposeInput["onInitialPreflight"]>>[0][] = [];
  const spy = vi.spyOn(dashboardRunners, "createDashboardPreflight").mockImplementation(input => {
    const composed = actual.createDashboardPreflight(input);
    const ports = composed.runners.runners.find(runner => runner.check === "ports.available");
    if (ports === undefined) throw new Error("ports runner missing");
    ports.run = async () => {
      probes++;
      return { check: ports.check, state: "unhealthy" as const, summary: "fixture frontend owner refused", impact: "fixture start refused" };
    };
    return composed;
  });
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      onInitialPreflight: report => { reports.push(report); } });
    const base = `http://127.0.0.1:${String(runtime.port)}`;
    const { credential, finish, draft } = await readyPublicSignUp(base);
    const failed = await finish();
    assert.equal(failed.status, 200);
    const body = PublicProfileStateSchema.parse(await failed.json()), registry = f.machine.readProfileRegistry();
    assert.equal(body.state, "active");
    if (body.state !== "active") throw new Error("mounted profile required");
    assert.deepEqual(body.firstRunCheck, { scope: "local-startup", profileId: draft.profileId, epoch: body.epoch, state: "failed", report: reports[0] });
    assert.equal(reports[0]?.results.some(result => result.status === "fail" && result.check === "ports.available"), true);
    assert.ok(registry.profiles[0]?.registration.onboardingCompletion);
    const replay = await finish(); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), body);
    assert.equal(probes, 1); assert.equal(reports.length, 1); assert.match(replay.headers.get("x-relay-session") ?? "", /^active\.[a-f0-9]{64}$/u);
    const state = await fetch(`${base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } });
    assert.equal(state.status, 200);
    assert.deepEqual(PublicProfileStateSchema.parse(await state.json()), { state: "signed-out", signUpRequired: false });
    assert.equal(failed.headers.has("x-relay-resume"), false);
    const login = await fetch(`${base}/api/v1/profile/state`);
    assert.ok(login.headers.get("x-relay-session"));
    const resumed = PublicProfileStateSchema.parse(await login.json()); assert.equal(resumed.state, "active");
    if (resumed.state !== "active") throw new Error("resumed profile required");
    assert.equal(resumed.profileId, draft.profileId);
    assert.equal(resumed.epoch, body.epoch);
    const afterResume = await finish();
    assert.deepEqual(await afterResume.json(), body);
    assert.equal(probes, 1); assert.equal(reports.length, 1);
    const session = login.headers.get("x-relay-session") ?? undefined; assert.ok(session);
    assert.equal((await fetch(`${base}/api/v1/bootstrap`, { headers: { "x-relay-session": session, origin: base } })).status, 200);
    const registryPath = join(f.machine.stateRoot, "machine", "profiles.json"), registration = f.machine.readProfileRegistry().profiles[0]?.registration;
    const stopping = runtime; runtime = undefined;
    await stopping.stop();
    assert.throws(() => f.machine.assertLive());
    await assertRuntimeLifetimeHeld(f.lifetime);
    const retained = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registryPath, "utf8")));
    assert.equal(retained.profiles.length, 1); assert.deepEqual(retained.profiles[0]?.registration, registration);
    await assert.rejects(fetch(`${base}/api/v1/profile/state`));
  } finally { spy.mockRestore(); await runtime?.stop(); f.machine.release(); rmSync(f.root, { recursive: true, force: true }); }
});

for (const phase of ["before-report", "after-report"] as const) it(`retains an unavailable or passed check when mounting fails ${phase}`, async () => {
  const f = await fixture();
  let probes = 0;
  if (phase === "before-report") {
    const actual = await vi.importActual<typeof dashboardRunners>("../../../../../src/backend/app/preflight/dashboard-runners.js");
    vi.spyOn(dashboardRunners, "createDashboardPreflight").mockImplementation(input => {
      const composed = actual.createDashboardPreflight(input);
      const ports = composed.runners.runners.find(runner => runner.check === "ports.available");
      if (ports === undefined) throw new Error("ports runner missing");
      ports.run = async () => { probes++; throw new Error("fixture local check could not complete"); };
      return composed;
    });
  } else {
    const actual = await vi.importActual<typeof httpServer>("../../../../../src/backend/transports/http/http-server.js");
    vi.spyOn(httpServer, "startDashboardHttpServer").mockImplementation(async input => {
      const listener = await actual.startDashboardHttpServer(input);
      return { ...listener, mount() { probes++; throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE"); } };
    });
  }
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const reports: Parameters<NonNullable<DashboardComposeInput["onInitialPreflight"]>>[0][] = [];
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      onInitialPreflight: report => { reports.push(report); } });
    const ready = await readyPublicSignUp(`http://127.0.0.1:${runtime.port}`), response = await ready.finish();
    const body = PublicProfileStateSchema.parse(await response.json());
    if (phase === "before-report") {
      assert.equal(response.status, 200);
      assert.equal(body.state, "active");
      if (body.state !== "active" || body.firstRunCheck?.state !== "failed") throw new Error("failed first-run check required");
      assert.equal(body.firstRunCheck.report.results.some(result => result.check === "ports.available" && result.status === "fail" && result.summary === "check did not complete (error)"), true);
      assert.ok(response.headers.get("x-relay-session"));
      assert.equal(reports.length, 1);
    } else {
      assert.deepEqual(body, { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE",
        firstRunCheck: { scope: "local-startup", profileId: ready.draft.profileId, epoch: f.machine.readProfileRegistry().sessionGeneration, state: "passed", report: reports[0] } });
      assert.equal(response.status, 409);
      assert.equal(response.headers.get("x-relay-session"), null);
      assert.equal(reports.length, 1);
    }
    const replay = await ready.finish(); assert.equal(replay.status, response.status); assert.deepEqual(await replay.json(), body); assert.equal(probes, 1);
  } finally { await runtime?.stop(); vi.restoreAllMocks(); f.machine.release(); rmSync(f.root, { recursive: true, force: true }); }
});

it("leaves unfinished Duo setup as an uncompleted refusal without a first-run result", async () => {
  const f = await fixture(), onInitialPreflight = vi.fn();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
      backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners, onInitialPreflight });
    const base = `http://127.0.0.1:${runtime.port}`;
    const postSignup = (body: unknown) => fetch(`${base}/api/v1/profile/sign-up`, {
      method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const details = { firstName: "Fixture", lastName: "Operator", email: "fixture@ucsd.edu", password: "disposable-fixture-password", ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password" };
    const { ucpathUsername: _username, ucpathPassword: _password, ...relayOnly } = details;
    const refused = await postSignup(relayOnly);
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.equal(refused.headers.get("x-relay-session"), null);
    for (const partial of [{ email: details.email }, { password: details.password }]) {
      const response = await postSignup({ firstName: details.firstName, lastName: details.lastName,
        ucpathUsername: details.ucpathUsername, ucpathPassword: details.ucpathPassword, ...partial });
      assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    }
    assert.deepEqual(await (await postSignup(details)).json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    const { email: _email, password: _localPassword, ...setup } = details;
    assert.deepEqual(await (await postSignup(setup)).json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    const { draft, credential } = historicalDraft(base);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response: Response = await fetch(`${base}/api/v1/profile/onboarding/complete`, { method: "POST", headers: { origin: base, "content-type": "application/json", "x-relay-session": credential },
        body: JSON.stringify({ operationId: draft.operationId }) });
      assert.equal(response.status, 409); assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" });
    }
    assert.equal(onInitialPreflight.mock.calls.length, 0); assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
    const current = PublicProfileStateSchema.parse(await (await fetch(`${base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
    assert.equal(current.state, "onboarding");
  } finally { await runtime?.stop(); f.machine.release(); rmSync(f.root, { recursive: true, force: true }); }
});

function holdInitialPreflight() {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const create = vi.mocked(dashboardRunners.createDashboardPreflight).getMockImplementation();
  assert.ok(create);
  vi.mocked(dashboardRunners.createDashboardPreflight).mockImplementationOnce(input => {
    const composed = create(input);
    const ports = composed.runners.runners.find(runner => runner.check === "ports.available");
    assert.ok(ports);
    const run = ports.run.bind(ports);
    ports.run = async context => {
      entered.resolve();
      await release.promise;
      return run(context);
    };
    return composed;
  });
  return { entered: entered.promise, release: release.resolve };
}

it("finishes setup without a Relay login and refuses another setup before, during and after Finish", async () => {
  const f = await fixture();
  const start = (admission = f.machine) => composeDashboardApplication({ lifetimeLock: f.lifetime, admission, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
    backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  let runtime = await start();
  try {
    const verifierPath = join(f.machine.stateRoot, "machine", "profile-verifiers.json");
    const verifier = () => existsSync(verifierPath);
    const original = verifier();
    const ready = await readyPublicSignUp(`http://127.0.0.1:${runtime.port}`, "confirmed", null);
    const duplicate = async () => {
      const before = f.machine.readProfileRegistry(), operations = f.machine.machine.readProfileOperations();
      for (const login of [{}, { email: "fixture@ucsd.edu", password: "disposable-fixture-password" }]) {
        const response = await ready.post("/api/v1/profile/sign-up", { firstName: "Other", lastName: "Operator",
          ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password", ...login });
        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
        assert.equal(response.headers.get("x-relay-session"), null);
        assert.deepEqual(f.machine.readProfileRegistry(), before);
        assert.deepEqual(f.machine.machine.readProfileOperations(), operations);
        assert.equal(verifier(), original);
      }
    };
    await duplicate();
    const preflight = holdInitialPreflight(), finishing = ready.finish();
    try {
      await Promise.race([preflight.entered, finishing.then(() => assert.fail("Finish returned before preflight"))]);
      assert.equal(f.machine.readProfileRegistry().profiles[0]?.lifecycle, "ready");
      await duplicate();
    } finally {
      preflight.release();
      await finishing;
    }
    const active = PublicProfileStateSchema.parse(await (await finishing).json());
    assert.ok(active.state === "active");
    assert.equal(active.profileId, ready.draft.profileId);
    assert.equal(Object.hasOwn(f.machine.readProfileRegistry().profiles[0] ?? {}, "relayEmail"), false);
    await duplicate();
    await runtime.stop();
    runtime = await start(acquireEntrypointAdmission(f.root, "shared", f.lifetime));
    const reopened = PublicProfileStateSchema.parse(await (await fetch(`http://127.0.0.1:${runtime.port}/api/v1/profile/state`)).json());
    assert.ok(reopened.state === "active");
    assert.equal(reopened.profileId, active.profileId);
    assert.equal(verifier(), original);
  } finally {
    await runtime.stop();
    f.machine.release();
    rmSync(f.root, { recursive: true, force: true });
  }
});
