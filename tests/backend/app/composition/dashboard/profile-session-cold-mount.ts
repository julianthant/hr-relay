import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { vi } from "vitest";
import type { DashboardComposeInput } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import * as startup from "../../../../../src/backend/app/composition/dashboard/runtime-startup.js";
import * as verifierStore from "../../../../../src/backend/storage/configuration/verifier-store.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";

export function start(fixture: Awaited<ReturnType<typeof publicProfileShellFixture>>, overrides: Partial<DashboardComposeInput> = {}) {
  return composeDashboardApplication({
    admission: fixture.machine, lifetimeLock: fixture.lifetime, isolation: rebuildRuntimeIsolation, repoRoot: fixture.root,
    backendPortOverride: 0, frontendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {},
    preflightRunnerFactory: healthyRuntimePreflightRunners, ...overrides,
  });
}

export function tabStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

async function holdColdMount(mounting: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>) {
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
  return { verified, observeJoin: () => { observeJoin = true; } };
}

async function joinMount(input: {
  origin: string; proof: string; epoch: number; machine: ReturnType<typeof acquireEntrypointAdmission>;
  requests: Promise<Response>[]; mounting: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>;
  join: Awaited<ReturnType<typeof holdColdMount>>;
}) {
  const { origin, proof, epoch, machine, requests, mounting, release, join: { verified, observeJoin } } = input;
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
  observeJoin();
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
  const settled = await state();
  assert.ok(settled.state === "active" && settled.epoch === epoch + 1);
}

export async function verifyColdMount() {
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
    const join = await holdColdMount(mounting, release);
    runtime = await start(fixture, { admission: machine, backendPortOverride: port });
    await joinMount({ origin, proof, epoch, machine, requests, mounting, release, join });
  } finally {
    release.resolve();
    await Promise.allSettled(requests);
    vi.mocked(verifierStore.createProfileVerifiers).mockReset();
    vi.mocked(startup.composeDashboardRuntime).mockReset();
    await runtime?.stop();
    machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function enrolledTabs(origin: string, proof: string, received: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>) {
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
  return tab;
}

export async function verifyBrowserSettlement() {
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
    const tab = enrolledTabs(origin, proof, received, release);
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
}
