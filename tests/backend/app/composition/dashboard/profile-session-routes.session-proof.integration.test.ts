import assert from "node:assert/strict";
import fs from "node:fs";
import { rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { it, vi } from "vitest";
import type { DashboardComposeInput } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import * as startup from "../../../../../src/backend/app/composition/dashboard/runtime-startup.js";
import * as verifierStore from "../../../../../src/backend/storage/configuration/verifier-store.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import * as storageCompose from "../../../../../src/backend/app/composition/profile-runtime.js";
import { readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { createServedOnboardingPort } from "../../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { DuoReenrolStateSchema, PROFILE_PENDING_REPLIES, PublicProfileStateSchema, type ProfilePendingState, type ProfileRequestKind } from "../../../../../src/models/profiles/public-profile.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";

vi.mock("../../../../../src/backend/app/composition/dashboard/runtime-startup.js", { spy: true });
vi.mock("../../../../../src/backend/storage/configuration/verifier-store.js", { spy: true });

function start(fixture: Awaited<ReturnType<typeof publicProfileShellFixture>>, overrides: Partial<DashboardComposeInput> = {}) {
  return composeDashboardApplication({
    admission: fixture.machine, lifetimeLock: fixture.lifetime, isolation: rebuildRuntimeIsolation, repoRoot: fixture.root,
    backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {},
    preflightRunnerFactory: healthyRuntimePreflightRunners, ...overrides,
  });
}

function tabStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

it("completes authenticated onboarding without sending a host cookie", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await start(fixture);
    const origin = `http://127.0.0.1:${runtime.port}`;
    const onboarding = await readyPublicSignUp(origin);
    const response = await onboarding.finish();
    assert.equal(response.status, 200);
    assert.equal(PublicProfileStateSchema.parse(await response.json()).state, "active");
    assert.equal(response.headers.has("set-cookie"), false);
    const registry = fixture.machine.readProfileRegistry(), epoch = registry.sessionGeneration;
    assert.ok(registry.activeProfileId);
    const binding = { installationId: registry.installationId, profileId: registry.activeProfileId, epoch, origin };
    const proof = response.headers.get("x-relay-resume");
    const verifiers = verifierStore.createProfileVerifiers(fixture.machine.stateRoot);
    assert.ok(proof && verifiers.verifyResumeProof(binding, proof));
    for (const changed of [{ installationId: crypto.randomUUID() }, { profileId: crypto.randomUUID() }, { epoch: epoch + 1 },
      { origin: `http://127.0.0.1:${runtime.port === 65535 ? 65534 : runtime.port + 1}` }]) assert.equal(verifiers.verifyResumeProof({ ...binding, ...changed }, proof), false);
    const fresh = createDashboardClient({ baseUrl: origin, fetchImpl: async (url, init) => {
      const reply = await fetch(url, init);
      if (new URL(url).pathname === "/api/v1/profile/resume" && !new Headers(init?.headers).has("x-relay-resume")) {
        assert.equal(reply.headers.has("x-relay-session"), false);
        assert.equal(reply.headers.has("x-relay-resume"), false);
        assert.equal(reply.headers.has("set-cookie"), false);
      }
      return reply;
    } });
    assert.deepEqual(await fresh.readProfileSession(), { state: "signed-out", signUpRequired: false });
    assert.deepEqual(await fresh.resumeProfile(), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
    await assert.rejects(fresh.bootstrap());
    const login = { email: "fixture@ucsd.edu", password: "disposable-fixture-password" };
    assert.equal((await fresh.signInProfile({ ...login, password: "incorrect-fixture-password" })).state, "refused");
    assert.equal((await fresh.signInProfile(login)).state, "active");
    assert.equal((await fresh.resumeProfile()).state, "active");
    assert.equal(fixture.machine.readProfileRegistry().sessionGeneration, epoch);
    await fresh.bootstrap();
    {
      const session = response.headers.get("x-relay-session");
      assert.ok(session);
      const registryPath = join(fixture.machine.stateRoot, "machine", "profiles.json");
      const lstat = fs.lstatSync;
      const witness = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
        assert.notEqual(args[0], registryPath, "a warmed mounted route must observe the registry asynchronously");
        return Reflect.apply(lstat, fs, args);
      });
      syncBuiltinESMExports();
      try {
        const missing = await fetch(origin + "/api/v1/missing", { headers: { "x-relay-session": session } });
        assert.equal(missing.status, 404);
        const state = await fetch(origin + "/api/v1/profile/state", { headers: { "x-relay-session": session } });
        assert.equal(state.status, 200);
        assert.equal(PublicProfileStateSchema.parse(await state.json()).state, "active");
      }
      finally { witness.mockRestore(); syncBuiltinESMExports(); }
    }
  } finally {
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("delivers protected resources only at the dashboard origin and discards a superseded read", async () => {
  const origin = "http://127.0.0.1:31001";
  const image = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
  let requests = 0;
  const client = createDashboardClient({ baseUrl: origin, fetchImpl: async (url, init) => {
    requests++;
    assert.equal(new URL(url).origin, origin);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    if (url.endsWith("/logout")) return Response.json({ state: "signed-out", signUpRequired: false });
    if (url.endsWith("/sign-in")) return Response.json({
      state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready",
    }, { headers: { "x-relay-session": "fixture-session", "x-relay-resume": "fixture-proof" } });
    const headers = new Headers(init?.headers);
    assert.ok(headers.get("x-relay-session") === "fixture-session");
    assert.equal(headers.has("x-relay-resume"), false);
    assert.equal(headers.has("cookie"), false);
    if (url.endsWith("/pending")) { started.resolve(); return image.promise; }
    return new Response("fixture image", { headers: { "content-type": "image/png" } });
  } });
  await client.signInProfile({ email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
  const signal = new AbortController().signal;
  await assert.rejects(client.fetchAuthenticatedResource("http://127.0.0.1:31002/artifacts/v1/image", signal));
  assert.equal(requests, 1);
  const resource = await client.fetchAuthenticatedResource(origin + "/artifacts/v1/image", signal);
  try { assert.equal(await (await fetch(resource.url)).text(), "fixture image"); }
  finally { resource.release(); }
  await assert.rejects(fetch(resource.url));
  const pending = client.fetchAuthenticatedResource(origin + "/artifacts/v1/pending", signal);
  await started.promise;
  await client.logOutProfile();
  image.resolve(new Response("superseded image"));
  await assert.rejects(pending);
});

it("joins two enrolled tabs through state and resume during a cold mount", async () => {
  const fixture = await publicProfileShellFixture();
  let machine = fixture.machine;
  let runtime: Awaited<ReturnType<typeof start>> | undefined;
  const mounting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests: Promise<Response>[] = [];
  try {
    runtime = await start(fixture);
    const port = runtime.port, origin = `http://127.0.0.1:${port}`;
    const enrollment = await (await readyPublicSignUp(origin)).finish();
    assert.equal(PublicProfileStateSchema.parse(await enrollment.json()).state, "active");
    const proof = enrollment.headers.get("x-relay-resume");
    assert.ok(proof);
    const epoch = machine.readProfileRegistry().sessionGeneration;
    await runtime.stop();
    runtime = undefined;
    machine = acquireEntrypointAdmission(fixture.root, "exclusive", fixture.lifetime);
    const actual = await vi.importActual<typeof startup>("../../../../../src/backend/app/composition/dashboard/runtime-startup.js");
    vi.mocked(startup.composeDashboardRuntime).mockImplementationOnce(async input => {
      mounting.resolve();
      await release.promise;
      return actual.composeDashboardRuntime(input);
    });
    const verified = Promise.withResolvers<void>();
    let observeJoin = false;
    const store = await vi.importActual<typeof verifierStore>("../../../../../src/backend/storage/configuration/verifier-store.js");
    vi.mocked(verifierStore.createProfileVerifiers).mockImplementation(root => {
      const verifiers = store.createProfileVerifiers(root);
      return { ...verifiers, verifyResumeProof(binding, supplied) {
        const valid = verifiers.verifyResumeProof(binding, supplied);
        if (valid && observeJoin) verified.resolve();
        return valid;
      } };
    });
    runtime = await start(fixture, { admission: machine, backendPortOverride: port });
    const state = async () => {
      const response = await fetch(origin + "/api/v1/profile/state", { headers: { origin, "x-relay-resume": proof } });
      return PublicProfileStateSchema.parse(await response.json());
    };
    const resume = (enrolled: boolean) => fetch(origin + "/api/v1/profile/resume", {
      method: "POST", headers: { origin, "content-type": "application/json", ...(enrolled && { "x-relay-resume": proof }) }, body: "{}",
    });
    const denied = await resume(false);
    assert.deepEqual(await denied.json(), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
    for (const header of ["x-relay-session", "x-relay-resume", "set-cookie"]) assert.equal(denied.headers.has(header), false);
    assert.equal(machine.readProfileRegistry().sessionGeneration, epoch);
    const resumable = { state: "signed-out", resumable: true, signUpRequired: false };
    assert.deepEqual(await state(), resumable);
    const firstRequest = resume(true);
    requests.push(firstRequest);
    await Promise.race([mounting.promise, firstRequest.then(() => assert.fail("first resume did not reach mount"))]);
    assert.equal(machine.readProfileRegistry().sessionGeneration, epoch + 1);
    assert.deepEqual(await state(), resumable);
    observeJoin = true;
    const secondRequest = resume(true);
    requests.push(secondRequest);
    await Promise.race([verified.promise, secondRequest.then(() => assert.fail("second resume did not join the mount"))]);
    release.resolve();
    const [first, second] = await Promise.all([firstRequest, secondRequest]);
    for (const response of [first, second]) {
      const session = PublicProfileStateSchema.parse(await response.json());
      assert.ok(session.state === "active" && session.epoch === epoch + 1);
      assert.ok(response.headers.has("x-relay-session") && response.headers.has("x-relay-resume"));
    }
    assert.ok(first.headers.get("x-relay-resume") === second.headers.get("x-relay-resume"));
    assert.deepEqual(await state(), { state: "signed-out", signUpRequired: false });
  } finally {
    release.resolve();
    await Promise.allSettled(requests);
    vi.mocked(verifierStore.createProfileVerifiers).mockReset();
    vi.mocked(startup.composeDashboardRuntime).mockReset();
    await runtime?.stop();
    machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("starts enrolled tabs while the cold mount response is awaiting browser settlement", async () => {
  const fixture = await publicProfileShellFixture();
  const received = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const pending: Promise<unknown>[] = [];
  let runtime: Awaited<ReturnType<typeof start>> | undefined, machine = fixture.machine;
  try {
    runtime = await start(fixture);
    const port = runtime.port, origin = `http://127.0.0.1:${port}`;
    const enrollment = await (await readyPublicSignUp(origin)).finish();
    const proof = enrollment.headers.get("x-relay-resume");
    assert.ok(proof);
    const epoch = machine.readProfileRegistry().sessionGeneration;
    await runtime.stop();
    runtime = undefined;
    machine = acquireEntrypointAdmission(fixture.root, "exclusive", fixture.lifetime);
    runtime = await start(fixture, { admission: machine, backendPortOverride: port });
    const localStorage = tabStorage();
    localStorage.setItem("relay.profile.resume", proof);
    const tab = (holdResponse: boolean) => {
      const entered = Promise.withResolvers<void>();
      vi.stubGlobal("window", { location: { origin }, localStorage, sessionStorage: tabStorage(), navigator: { locks: {
        request: (key: string, run: () => unknown) => {
          const queued = navigator.locks.request(key, run);
          if (!holdResponse) entered.resolve();
          return queued;
        },
      } } });
      try {
        const client = createDashboardClient({ baseUrl: origin, fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          if (holdResponse && url.endsWith("/resume")) {
            assert.equal(response.status, 200);
            received.resolve();
            await release.promise;
          } else if (!holdResponse) entered.resolve();
          return response;
        } });
        return { client, entered: entered.promise };
      } finally { vi.unstubAllGlobals(); }
    };
    const first = tab(true), discovered = tab(false);
    const resumable = { state: "signed-out", signUpRequired: false, resumable: true };
    assert.deepEqual(await first.client.readProfileSession(), resumable);
    assert.deepEqual(await discovered.client.readProfileSession(), resumable);
    const mounting = first.client.resumeProfile();
    pending.push(mounting);
    await Promise.race([received.promise, mounting.then(() => assert.fail("cold response was not held"))]);
    assert.equal(machine.readProfileRegistry().sessionGeneration, epoch + 1);
    const arriving = tab(false);
    const discovery = arriving.client.readProfileSession();
    pending.push(discovery);
    await arriving.entered;
    const joining = discovered.client.resumeProfile();
    pending.push(joining);
    release.resolve();
    assert.equal((await mounting).state, "active");
    assert.deepEqual(await discovery, resumable);
    assert.equal((await joining).state, "active");
    assert.equal((await arriving.client.resumeProfile()).state, "active");
    assert.equal(machine.readProfileRegistry().sessionGeneration, epoch + 1);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    await runtime?.stop();
    machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it.each(["logout", "login before settlement", "login after settlement", "login during deletion"] as const)("recovers the initiating tab through %s", async entry => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const clock = manualClock(new Date("2026-11-04T12:00:00Z"));
  const settlement = vi.spyOn(AuthorityDatabase.prototype, "settlePendingLogout");
  const actual = await vi.importActual<typeof startup>("../../../../../src/backend/app/composition/dashboard/runtime-startup.js");
  vi.mocked(startup.composeDashboardRuntime).mockImplementationOnce(async input => {
    const mounted = await actual.composeDashboardRuntime(input);
    let held = true;
    return { ...mounted, async detach() {
      if (held && entry === "login before settlement") { held = false; throw new Error("fixture detach delayed"); }
      await mounted.detach();
      if (held) { held = false; throw new Error("fixture closure confirmation delayed"); }
    } };
  });
  try {
    runtime = await start(fixture, { clock });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    assert.equal(PublicProfileStateSchema.parse(await enrolled.json()).state, "active");
    const localStorage = tabStorage(), sessionStorage = tabStorage();
    const load = () => {
      vi.stubGlobal("window", { location: { origin }, localStorage, sessionStorage,
        navigator: { locks: { request: (_name: string, callback: () => unknown) => callback() } } });
      try { return createDashboardClient({ baseUrl: origin }); } finally { vi.unstubAllGlobals(); }
    };
    const first = load();
    const active = await first.signInProfile({ email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    assert.ok(active.state === "active");
    const confirmation = { confirmed: true as const, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
    const interruption = entry === "login during deletion" ? await first.deleteProfileAccount(confirmation) : await first.logOutProfile();
    assert.equal(interruption.state, "error");
    const journalOpen = entry === "login before settlement";
    assert.deepEqual(fixture.machine.profiles.readPendingLogoutProfileIds(), journalOpen ? [active.profileId] : []);
    const settlementsBeforeLogin = journalOpen ? 0 : 1;
    assert.equal(settlement.mock.calls.length, settlementsBeforeLogin);
    assert.equal(fixture.machine.readProfileRegistry().activeProfileId, null);
    const stranger = createDashboardClient({ baseUrl: origin });
    assert.equal((await stranger.readProfileSession()).state, "signed-out");
    assert.deepEqual(await stranger.logOutProfile(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    const reloaded = load();
    assert.equal((await reloaded.readProfileSession()).state, "cancelling");
    const details = { firstName: "", lastName: "", email: "fixture@ucsd.edu", password: "disposable-fixture-password" };
    const settled: string[] = [];
    const form = createServedOnboardingPort(reloaded, state => settled.push(state.state));
    assert.deepEqual(await stranger.signInProfile({ email: details.email, password: details.password }),
      { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" });
    if (entry === "login during deletion") {
      assert.deepEqual(await form.submit("login", details), { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" });
      assert.equal((await reloaded.readProfileSession()).state, "cancelling");
      assert.deepEqual(await reloaded.logOutProfile(), { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" });
      assert.deepEqual(await reloaded.deleteProfileAccount({ ...confirmation, expectedEpoch: active.epoch + 1 }),
        { state: "refused", code: "PROFILE_SESSION_STALE" });
      assert.ok(fixture.machine.readProfileRegistry().profiles.some(row => row.profileId === active.profileId));
      assert.equal(settlement.mock.calls.length, 1);
      return;
    }
    assert.deepEqual(await reloaded.deleteProfileAccount(confirmation), { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" });
    const signedOut = { state: "signed-out", signUpRequired: false };
    if (entry === "logout") {
      assert.deepEqual(await reloaded.logOutProfile(), signedOut);
    } else {
      const refused = { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" };
      for (let attempt = 0; attempt < 5; attempt++) {
        assert.deepEqual(await form.submit("login", { ...details, password: "incorrect-fixture-password" }), refused);
      }
      assert.deepEqual(await form.submit("login", details), refused);
      assert.equal(settlement.mock.calls.length, settlementsBeforeLogin);
      clock.advanceWall(60_001);
      assert.equal((await reloaded.readProfileSession()).state, "cancelling");
      assert.deepEqual(await form.submit("login", details), signedOut);
      assert.deepEqual(settled, [...Array<string>(6).fill("refused"), "signed-out"]);
    }
    assert.deepEqual(await load().logOutProfile(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.equal(settlement.mock.calls.length, 1);
    assert.equal(fixture.machine.readProfileRegistry().sessionGeneration, active.epoch + 1);
  } finally {
    settlement.mockRestore();
    vi.mocked(startup.composeDashboardRuntime).mockReset();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("admits the owned frontend but refuses its use of the backend origin's active credential", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const path = "/api/v1/profile/state";
  const frontend = createServer((incoming, outgoing) => {
    if (!runtime || incoming.url !== path || incoming.method !== "GET") { outgoing.writeHead(404).end(); return; }
    const upstream = request({ hostname: "127.0.0.1", port: runtime.port, path, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", error => outgoing.destroy(error));
    upstream.end();
  });
  try {
    await new Promise<void>((resolve, reject) => { frontend.once("error", reject); frontend.listen(0, "127.0.0.1", resolve); });
    const address = frontend.address();
    assert.ok(address && typeof address === "object");
    let probed = false;
    runtime = await start(fixture, {
      frontendPortOverride: address.port,
      frontendProbe: async ({ port }) => { assert.equal(port, address.port); probed = true; return { state: "owned" }; },
    });
    const origin = `http://127.0.0.1:${runtime.port}`, otherOrigin = `http://127.0.0.1:${address.port}`;
    const enrollment = await (await readyPublicSignUp(origin)).finish();
    const credential = enrollment.headers.get("x-relay-session");
    assert.ok(credential);
    const stateAt = async (target: string) => {
      const response = await fetch(target + path, { headers: { origin: target, "x-relay-session": credential } });
      assert.equal(response.status, 200);
      return PublicProfileStateSchema.parse(await response.json());
    };
    assert.equal((await stateAt(origin)).state, "active");
    assert.deepEqual(await stateAt(otherOrigin), { state: "signed-out", signUpRequired: false });
    assert.ok(probed);
  } finally {
    await frontend[Symbol.asyncDispose]();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("tells a valid switch to another person why a busy pending logout still blocks it", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, busy = false;
  const queued = RunRecordSchema.parse(QUEUED_RUN);
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const settle = AuthorityDatabase.prototype.settlePendingLogout;
  const settlement = vi.spyOn(AuthorityDatabase.prototype, "settlePendingLogout").mockImplementation(async function (this: AuthorityDatabase, ...args) {
    const stopped = await settle.apply(this, args);
    return busy ? { ...stopped, facts: { ...stopped.facts, runs: [queued] } } : stopped;
  });
  try {
    // The settlement reports a run the store never held, so the stopped store cannot prove the closure a shutdown backup needs.
    runtime = await start(fixture, { shutdownBackup: async () => {} });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const other = await (await readyPublicSignUp(origin, "confirmed", "other@ucsd.edu")).finish();
    assert.equal(PublicProfileStateSchema.parse(await other.json()).state, "active");
    const post = (path: string, body: unknown, credential: string) => fetch(`${origin}${path}`, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": credential }, body: JSON.stringify(body) });
    const otherCredential = other.headers.get("x-relay-session") ?? undefined; assert.ok(otherCredential);
    assert.equal(PublicProfileStateSchema.parse(await (await post("/api/v1/profile/logout", {}, otherCredential)).json()).state, "signed-out");
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    assert.equal(PublicProfileStateSchema.parse(await enrolled.json()).state, "active");
    const credential = enrolled.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    busy = true;
    const counts = { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 };
    const logout = PublicProfileStateSchema.parse(await (await post("/api/v1/profile/logout", {}, credential)).json());
    assert.deepEqual(logout.state === "cancelling" && logout.busyCounts, counts);
    const wrong = await post("/api/v1/profile/sign-in", { email: "other@ucsd.edu", password: "incorrect-fixture-password" }, credential);
    assert.deepEqual(PublicProfileStateSchema.parse(await wrong.json()), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
    const switching = await post("/api/v1/profile/sign-in", { email: "other@ucsd.edu", password: "disposable-fixture-password" }, credential);
    assert.equal(switching.status, 409);
    assert.deepEqual(PublicProfileStateSchema.parse(await switching.json()), { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts: counts });
  } finally {
    settlement.mockRestore();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("joins a repeated log out to the pending one instead of refusing it", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const queued = RunRecordSchema.parse(QUEUED_RUN), entered = Promise.withResolvers<undefined>(), gate = Promise.withResolvers<undefined>();
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const settle = AuthorityDatabase.prototype.settlePendingLogout;
  const settlement = vi.spyOn(AuthorityDatabase.prototype, "settlePendingLogout").mockImplementation(async function (this: AuthorityDatabase, ...args) {
    entered.resolve(undefined); await gate.promise;
    const stopped = await settle.apply(this, args);
    return { ...stopped, facts: { ...stopped.facts, runs: [queued] } };
  });
  try {
    runtime = await start(fixture, { shutdownBackup: async () => {} });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    const credential = enrolled.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const logout = () => fetch(`${origin}/api/v1/profile/logout`, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": credential }, body: "{}" });
    const first = logout();
    await entered.promise;
    const repeated = await logout();
    assert.equal(repeated.status, 200);
    const joined = PublicProfileStateSchema.parse(await repeated.json());
    gate.resolve(undefined);
    const settled = PublicProfileStateSchema.parse(await (await first).json());
    assert.equal(joined.state, "cancelling");
    assert.equal(settled.state, "cancelling");
    assert.equal(joined.state === "cancelling" && settled.state === "cancelling" && joined.operationId === settled.operationId, true);
    assert.deepEqual(settled.state === "cancelling" && settled.busyCounts, { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 });
  } finally {
    gate.resolve(undefined);
    settlement.mockRestore();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("keeps a log out repeated during the pre-revocation drain a typed wait without a fault until the first one settles", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const entered = Promise.withResolvers<undefined>(), gate = Promise.withResolvers<undefined>();
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const profile = compose(input);
    return { ...profile, logout: { ...profile.logout, async drainForLogout(token) { entered.resolve(undefined); await gate.promise; return profile.logout.drainForLogout(token); } } };
  });
  try {
    runtime = await start(fixture);
    const origin = `http://127.0.0.1:${runtime.port}`;
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    const credential = enrolled.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const headers = { origin, "content-type": "application/json", "x-relay-session": credential };
    const logout = () => fetch(`${origin}/api/v1/profile/logout`, { method: "POST", headers, body: "{}" });
    const faults = () => {
      const log = readLocalDebugLog(fixture.machine.stateRoot);
      return log.state === "absent" ? 0 : log.records.filter(record => JSON.stringify(record).includes("\"profile-request\"")).length;
    };
    const before = faults();
    const first = logout();
    await entered.promise;
    const repeated = await logout();
    assert.deepEqual([repeated.status, await repeated.json()], [409, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }]);
    const read = await fetch(`${origin}/api/v1/profile/state`, { headers });
    assert.deepEqual([read.status, await read.json()], [409, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }]);
    assert.equal(faults(), before);
    gate.resolve(undefined);
    assert.deepEqual(PublicProfileStateSchema.parse(await (await first).json()), { state: "signed-out", signUpRequired: false });
    assert.equal(PublicProfileStateSchema.parse(await (await fetch(`${origin}/api/v1/profile/state`, { headers })).json()).state, "signed-out");
  } finally {
    gate.resolve(undefined);
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

const OPERATION = "00000000-0000-4000-8000-0000000000a1";

it("serves every cell of the log out lifecycle as a typed wait with its counts, without a fault or a custody change", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  let profile: ReturnType<typeof storageCompose.composeProfileRuntime> | undefined, token: string | undefined, database: AuthorityDatabase | undefined;
  let draining: PromiseWithResolvers<undefined> | undefined, resuming: PromiseWithResolvers<undefined> | undefined;
  // Set to change the profile's custody once between a proved-idle drain and its revocation.
  let changeCustody: (() => void) | undefined;
  const entered = Promise.withResolvers<undefined>(), settling = Promise.withResolvers<undefined>();
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const composed = compose(input); profile = composed;
    return { ...composed,
      storage: { ...composed.storage, selectedContext(selected) { const context = composed.storage.selectedContext(selected); token = selected; database = context.database; return context; } },
      logout: { ...composed.logout, async drainForLogout(selected) {
        if (draining !== undefined) { entered.resolve(undefined); await draining.promise; }
        await composed.logout.drainForLogout(selected);
        changeCustody?.(); changeCustody = undefined;
      } } };
  });
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const settle = AuthorityDatabase.prototype.settlePendingLogout;
  const settlement = vi.spyOn(AuthorityDatabase.prototype, "settlePendingLogout").mockImplementation(async function (this: AuthorityDatabase, ...args) {
    if (resuming !== undefined) { settling.resolve(undefined); await resuming.promise; }
    return settle.apply(this, args);
  });
  // Holds the next registry proof, once, until the test releases it.
  let proofHold: PromiseWithResolvers<undefined> | undefined;
  const proving = Promise.withResolvers<undefined>(), registryPath = join(fixture.machine.stateRoot, "machine", "profiles.json");
  // A warmed registry proof observes the registry through an asynchronous lstat, which is where it is held.
  const lstat = fs.promises.lstat;
  const proof = vi.spyOn(fs.promises, "lstat").mockImplementation(async (...args) => {
    const hold = args[0] === registryPath ? proofHold : undefined;
    if (hold !== undefined) { proofHold = undefined; proving.resolve(undefined); await hold.promise; }
    return Reflect.apply(lstat, fs.promises, args) as never;
  });
  syncBuiltinESMExports();
  try {
    runtime = await start(fixture);
    const origin = `http://127.0.0.1:${runtime.port}`;
    const post = (path: string, body: unknown, sessionCredential: string) => fetch(`${origin}${path}`, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": sessionCredential }, body: JSON.stringify(body) });
    const other = await (await readyPublicSignUp(origin, "confirmed", "other@ucsd.edu")).finish();
    const otherCredential = other.headers.get("x-relay-session") ?? undefined; assert.ok(otherCredential);
    assert.equal(PublicProfileStateSchema.parse(await (await post("/api/v1/profile/logout", {}, otherCredential)).json()).state, "signed-out");
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    const credential = enrolled.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    assert.ok(profile && token && database);
    const store = database;
    let holding = true;
    profile.activity.registerCommandActivity(token, { hasUnquiescedWork: () => holding, requestCancellation() {}, awaitCancellation: () => Promise.resolve() });
    const counts = { runs: 0, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 1 };
    const logout = () => post("/api/v1/profile/logout", {}, credential);
    const switchPerson = () => post("/api/v1/profile/sign-in", { email: "other@ucsd.edu", password: "disposable-fixture-password" }, credential);
    const signInAgain = () => post("/api/v1/profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" }, credential);
    const readState = () => fetch(`${origin}/api/v1/profile/state`, { headers: { origin, "x-relay-session": credential } });
    // What the session sends for each request kind of the lifecycle.
    const requests: Readonly<Record<ProfileRequestKind, readonly (() => Promise<Response>)[]>> = {
      logout: [logout],
      read: [readState],
      "sign-in": [switchPerson, signInAgain],
      duo: ["read", "commit", "cancel"].map(step => () => post(`/api/v1/profile/duo/reenrol/${step}`, { operationId: OPERATION }, credential)),
    };
    const faults = () => {
      const log = readLocalDebugLog(fixture.machine.stateRoot);
      return log.state === "absent" ? 0 : log.records.filter(record => JSON.stringify(record).includes("\"profile-request\"")).length;
    };
    const waits = async (label: string, ask: () => Promise<Response>, code: string, busyCounts: typeof counts | undefined, custody = true) => {
      const before = faults(), admission = custody ? store.authority.runs.admission() : undefined, response = await ask();
      assert.deepEqual([response.status, await response.json()], [409, { state: "refused", code, ...(busyCounts !== undefined && { busyCounts }) }], label);
      assert.equal(faults(), before, `${label} wrote a fault`);
      if (custody) assert.deepEqual(store.authority.runs.admission(), admission, `${label} changed custody`);
    };
    const cells = async (state: ProfilePendingState, busyCounts: typeof counts | undefined, custody = true) => {
      const replies: Partial<Record<ProfileRequestKind, string>> = PROFILE_PENDING_REPLIES[state];
      for (const kind of ["logout", "read", "sign-in", "duo"] as const) {
        const code = replies[kind];
        if (code === undefined) continue;
        for (const ask of requests[kind]) await waits(`${state}: ${kind}`, ask, code, busyCounts, custody);
      }
    };

    // No log out pending: the busy mounted profile refuses a valid switch to another person.
    await waits("mounted: sign-in", switchPerson, "PROFILE_TRANSITION_BLOCKED", counts);

    // A call admitted before the log out whose body arrives after the drain starts meets the lifecycle again.
    const delayedPost = (path: string, body: unknown) => {
      const answered = Promise.withResolvers<Response>();
      const delayed = httpRequest(`${origin}${path}`, { method: "POST",
        headers: { origin, "content-type": "application/json", "x-relay-session": credential } }, reply => {
        const chunks: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => { chunks.push(chunk); });
        reply.on("end", () => { answered.resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: reply.statusCode ?? 0 })); });
      });
      delayed.on("error", error => { answered.reject(error); });
      delayed.flushHeaders();
      return () => { delayed.end(JSON.stringify(body)); return answered.promise; };
    };
    // A session read admitted before the log out whose registry proof ends after the drain starts.
    assert.equal(PublicProfileStateSchema.parse(await (await readState()).json()).state, "active");
    proofHold = Promise.withResolvers<undefined>();
    const releaseRead = proofHold.resolve, delayedRead = readState();
    await proving.promise;
    const delayedDuo = delayedPost("/api/v1/profile/duo/reenrol/commit", { operationId: OPERATION });
    const delayedSignIn = delayedPost("/api/v1/profile/sign-in", { email: "other@ucsd.edu", password: "disposable-fixture-password" });
    const heldSignIn = delayedPost("/api/v1/profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    assert.equal(PublicProfileStateSchema.parse(await (await readState()).json()).state, "active");

    draining = Promise.withResolvers<undefined>();
    const first = logout();
    await entered.promise;
    await waits("logout-draining: read whose proof ended after the drain started", () => { releaseRead(undefined); return delayedRead; }, "PROFILE_LOGOUT_BLOCKED", counts);
    await waits("logout-draining: duo body after the drain started", delayedDuo, "PROFILE_TRANSITION_BLOCKED", counts);
    await waits("logout-draining: sign-in body after the drain started", delayedSignIn, "PROFILE_TRANSITION_BLOCKED", counts);
    await cells("logout-draining", counts);
    const foreign = await post("/api/v1/profile/duo/reenrol/read", { operationId: OPERATION }, "relay-profile-session=foreign");
    assert.deepEqual([foreign.status, await foreign.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }], "a stale credential stays stale");
    draining.resolve(undefined);
    draining = undefined;

    const before = faults(), busyFirst = await first;
    assert.deepEqual([busyFirst.status, await busyFirst.json()], [409, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED", busyCounts: counts }]);
    assert.equal(faults(), before);
    assert.equal(store.authority.runs.admission().state, "draining");
    await cells("logout-held", counts);
    // Held sign-ins wait for the log out with its counts: a switch, the same person, a body that arrived after the hold, and a fresh tab.
    await waits("logout-held: switch", switchPerson, "PROFILE_TRANSITION_BLOCKED", counts);
    await waits("logout-held: same-profile sign-in", signInAgain, "PROFILE_TRANSITION_BLOCKED", counts);
    await waits("logout-held: same-profile sign-in body after the hold", heldSignIn, "PROFILE_TRANSITION_BLOCKED", counts);
    let freshCredential: string | null | undefined;
    await waits("logout-held: same-profile sign-in from a fresh tab", async () => {
      const response = await fetch(`${origin}/api/v1/profile/sign-in`, { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email: "fixture@ucsd.edu", password: "disposable-fixture-password" }) });
      freshCredential = response.headers.get("x-relay-session"); return response;
    }, "PROFILE_TRANSITION_BLOCKED", counts);
    assert.equal(freshCredential, null, "a held sign-in issues no credential");
    // A served log out of the held state waits the same way: it proves idle again.
    await waits("logout-held: logout", logout, "PROFILE_LOGOUT_BLOCKED", counts);

    // Custody that changes after the drain proved idle keeps the admission hold for a fresh proof; the read and the retry stay current.
    holding = false;
    const observe = store.readProfileResourceCustody.bind(store), queued = RunRecordSchema.parse(QUEUED_RUN);
    changeCustody = () => { vi.spyOn(store, "readProfileResourceCustody").mockImplementationOnce(() => ({ ...observe(), runs: [queued] })); };
    await waits("logout-ready: custody changed before revocation", logout, "PROFILE_LOGOUT_BLOCKED", undefined);
    assert.equal(store.authority.runs.admission().state, "draining");
    await cells("logout-held", undefined);

    resuming = Promise.withResolvers<undefined>();
    const last = logout();
    await settling.promise;
    await cells("logout-resuming", undefined, false);
    resuming.resolve(undefined);
    assert.deepEqual(PublicProfileStateSchema.parse(await (await last).json()), { state: "signed-out", signUpRequired: false });
  } finally {
    draining?.resolve(undefined); resuming?.resolve(undefined); proofHold?.resolve(undefined);
    settlement.mockRestore(); proof.mockRestore(); syncBuiltinESMExports();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("answers Cancel setup and log out from a second tab with typed waits while an automatic switch drains the same draft, then the switch commits", async () => {
  const fixture = await publicProfileShellFixture();
  const synthetic = syntheticOnboardingDuo(), entered = Promise.withResolvers<undefined>();
  let closing: PromiseWithResolvers<undefined> | undefined;
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, database: AuthorityDatabase | undefined;
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const composed = compose(input);
    return { ...composed, storage: { ...composed.storage, selectedContext(selected) { const context = composed.storage.selectedContext(selected); database = context.database; return context; } } };
  });
  try {
    runtime = await start(fixture, { onboardingDuo: { ...synthetic, async closeBrowser(browser) {
      if (closing !== undefined) { entered.resolve(undefined); await closing.promise; }
      return synthetic.closeBrowser(browser);
    } } });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    const credential = enrolled.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    // Both tabs carry the same session credential.
    const post = (step: string, body: unknown) => fetch(`${origin}/api/v1/profile/duo/reenrol/${step}`, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": credential }, body: JSON.stringify(body) });
    const begun = DuoReenrolStateSchema.parse(await (await post("begin", {})).json()), operationId = begun.operationId;
    assert.equal((await post("browser", { operationId })).status, 200);
    const started = DuoReenrolStateSchema.parse(await (await post("start", { operationId, method: "key" })).json());
    const confirmed = DuoReenrolStateSchema.parse(await (await post("confirm", { operationId, method: "key", attemptId: started.methods.key.attemptId, operatorConfirmed: true })).json());
    assert.equal(confirmed.step, "ready");
    const faults = () => {
      const log = readLocalDebugLog(fixture.machine.stateRoot);
      return log.state === "absent" ? 0 : log.records.filter(record => JSON.stringify(record).includes("\"profile-request\"")).length;
    };

    closing = Promise.withResolvers<undefined>();
    const switching = post("commit", { operationId });
    await entered.promise;
    // Tracked work starts while the switch closes the browser, after its idle proof: both waits carry its count.
    assert.ok(database);
    const observe = database.readProfileResourceCustody.bind(database), queued = RunRecordSchema.parse(QUEUED_RUN);
    const custody = vi.spyOn(database, "readProfileResourceCustody").mockImplementation(() => ({ ...observe(), runs: [queued] }));
    const busyCounts = { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 };
    const before = faults(), cancel = await post("cancel", { operationId });
    assert.deepEqual([cancel.status, await cancel.json()], [409, { state: "refused", code: "PROFILE_DUO_REENROL_BUSY", busyCounts }]);
    // Log out from another tab meets the same drain and waits as a log out, so the dashboard asks it again.
    const logout = () => fetch(`${origin}/api/v1/profile/logout`, { method: "POST", headers: { origin, "content-type": "application/json", "x-relay-session": credential }, body: "{}" });
    const waitingLogout = await logout(), waited = PublicProfileStateSchema.parse(await waitingLogout.json());
    assert.deepEqual([waitingLogout.status, waited], [409, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED", busyCounts }]);
    assert.equal(faults(), before, "a busy wait wrote a fault");
    custody.mockRestore();
    closing.resolve(undefined);
    const switched = PublicProfileStateSchema.parse(await (await switching).json());
    assert.deepEqual([switched.state, switched.state === "active" && switched.duoState], ["active", "ready"]);
    // The retried cancel meets the committed draft: a terminal answer, not another wait.
    const retried = await post("cancel", { operationId });
    assert.deepEqual([retried.status, await retried.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
    // The asked-again log out settles once the switch is done.
    assert.equal(PublicProfileStateSchema.parse(await (await logout()).json()).state, "signed-out");
  } finally {
    closing?.resolve(undefined);
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
