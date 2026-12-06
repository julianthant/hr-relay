import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, it } from "vitest";
import { createProfileOnboardingDuoProvider, ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { warmOnboardingChromium } from "../../../support/helpers/browser/onboarding-chromium.js";

beforeAll(warmOnboardingChromium);

async function stopRecoveryFixture(
  processes: readonly { process: OwnedBrowserProcess }[],
  stopRuntime: () => Promise<void>,
  failure: unknown,
  label: string,
): Promise<void> {
  for (const entry of processes) try { await entry.process.stop(5000); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
  try { await stopRuntime(); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
  if (failure !== undefined) throw failure instanceof Error ? failure : new Error(label, { cause: failure });
}

for (const expire of [false, true]) it(`real public Reopen proves owned stop, native retry and exact request custody (expired=${expire})`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-public-reopen-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await runtimeLifetimeLock(), machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding"); mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const roots = createBrowserRoots(machine), processes: { process: OwnedBrowserProcess; native: boolean }[] = [];
  let stopRefused = false, nativeCloseRefused = false, holdNative = false, mainLaunches = 0, nativeLaunches = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let lateDone: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const provider = createProfileOnboardingDuoProvider({ browserRoots: { ...roots, async withUnused(directory, probe, body, owner) {
    try { return await roots.withUnused(directory, probe, body, owner); } finally { lateDone?.resolve(); }
  } }, browserRoot, extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000,
    focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected native return"); } },
    launcher: { async launch(input) {
      const native = input.nativeOnly === true;
      const context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true, ownedProcess: process => {
        processes.push({ process, native });
        input.ownedProcess?.({ exited: () => process.exited(), onExit: callback => process.onExit(callback), async stop(timeout, graceful) {
          if (!native && stopRefused || native && nativeCloseRefused && graceful) throw new Error("synthetic owned stop refused");
          await process.stop(timeout, graceful);
        } });
      } });
      if (native) { nativeLaunches++; if (holdNative) { entered.resolve(); await release.promise; } }
      else { mainLaunches++; await context.route("https://**/*", route => route.abort()); }
      return context;
    } },
  });
  const runtime = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, onboardingDuo: provider });
  const base = `http://127.0.0.1:${runtime.port}`;
  let credential: string | undefined, failure: unknown;
  const post = (path: string, body: unknown, session = credential) => fetch(`${base}/api/v1/profile/${path}`, { method: "POST", headers: {
    origin: base, "content-type": "application/json", ...(session === undefined ? {} : { "x-relay-session": session }) }, body: JSON.stringify(body) });
  try {
    const signup = await post("sign-up", withFixtureUcpath({ firstName: "Synthetic", lastName: "Reopen", email: "synthetic-reopen@ucsd.edu", password: "synthetic-reopen-password" }));
    const draft = PublicProfileStateSchema.parse(await signup.json()); assert.equal(draft.state, "onboarding"); if (draft.state !== "onboarding") throw new Error("draft required");
    credential = signup.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const shown = PublicProfileStateSchema.parse(await (await post("onboarding/duo/browser", { operationId: draft.operationId })).json());
    assert.equal(shown.state, "onboarding"); if (shown.state !== "onboarding") throw new Error("open draft required");
    const request = { operationId: draft.operationId, generation: shown.browser.generation };
    const operationPath = join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`), before = readFileSync(operationPath);
    const reopen = () => post("onboarding/duo/reopen", request);
    assert.equal((await post("onboarding/duo/reopen", { ...request, generation: request.generation - 1 })).status, 409);
    assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 0);
    stopRefused = true;
    const stopped = await reopen(); assert.equal(stopped.status, 409); assert.deepEqual(await stopped.json(), { state: "refused", code: "DUO_SETUP_STOP_FAILED" });
    assert.equal(processes[0]?.process.exited(), false);
    const proveClosureBlocksOtherActions = async () => {
      for (const action of ["duo/browser", "duo/portal", "duo/start", "cancel", "complete"]) {
        const refused = await post(`onboarding/${action}`, { operationId: draft.operationId, ...(action === "duo/start" ? { method: "key" } : {}) });
        assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
      }
      assert.deepEqual(readFileSync(operationPath), before); assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 0);
    };
    await proveClosureBlocksOtherActions();
    stopRefused = false; nativeCloseRefused = true;
    const files = await reopen(); assert.equal(files.status, 409); assert.deepEqual(await files.json(), { state: "refused", code: "DUO_SETUP_FILES_BUSY" });
    assert.equal(processes[0]?.process.exited(), true); assert.equal(processes[1]?.process.exited(), false);
    assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 1);
    assert.equal((await post("onboarding/duo/reopen", request, "relay-profile-onboarding=foreign")).status, 409);
    assert.equal(processes[1]?.process.exited(), false, "a foreign request cannot stop the retained probe");
    nativeCloseRefused = false;
    const proveExpiredRequest = async () => {
      holdNative = true; lateDone = Promise.withResolvers<void>();
      const first = reopen(), duplicate = reopen(); await entered.promise;
      const directory = roots.signupRoot({ profileId: draft.profileId, profileRoot: browserRoot, credentialFingerprint: null,
        owner: { kind: "signup", operationId: draft.operationId, accountId: SignUpOperationSchema.parse(JSON.parse(before.toString())).onboarding!.accountId, providerGeneration: 1 } })?.profileDirectory;
      assert.ok(directory);
      for (const response of await Promise.all([first, duplicate])) { assert.equal(response.status, 409); assert.deepEqual(await response.json(), { state: "refused", code: "DUO_SETUP_FILES_BUSY" }); }
      assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 2); assert.deepEqual(readFileSync(operationPath), before);
      holdNative = false; release.resolve(); await lateDone.promise;
      assert.equal(realpathSync(directory), directory, "late native closure cannot remove the old profile after its request expired");
      assert.deepEqual(readFileSync(operationPath), before);
    };
    if (expire) await proveExpiredRequest();
    const [first, duplicate] = await Promise.all([reopen(), reopen()]);
    assert.equal(first.status, 200); assert.equal(duplicate.status, 200);
    const fresh = PublicProfileStateSchema.parse(await first.json()); assert.equal(fresh.state, "onboarding"); if (fresh.state !== "onboarding") throw new Error("fresh draft required");
    assert.equal(fresh.browser.generation, request.generation + 1); assert.equal(mainLaunches, 2);
    assert.equal((await reopen()).status, 409, "stale generation cannot stop the fresh child");
    assert.equal(processes.filter(entry => !entry.native).at(-1)?.process.exited(), false);
    const cancelled = await post("onboarding/cancel", { operationId: draft.operationId }); assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { state: "signed-out" }); assert.ok(processes.every(entry => entry.process.exited()));
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
  } catch (error) { failure = error; }
  finally {
    release.resolve();
    await stopRecoveryFixture(processes, async () => { await runtime.stop(); machine.release(); }, failure, "native-public-reopen-failed");
  }
});

for (const phase of ["prelaunch", "clean-setup", "unproved-setup", "foreign"] as const) it(`real public Cancel after old Unknown recovery and failed replacement: ${phase}`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-failed-replacement-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await runtimeLifetimeLock(), machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding"); mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const processes: { process: OwnedBrowserProcess; native: boolean }[] = [], foreign = new AuthoritySourceClosureUnprovedError([new Error("controlled foreign source")]);
  const foreignProof = createBrowserSourceRecovery(); foreignProof.retain(foreign);
  let failReplacement = false, failCapture = false, nativeCloseRefused = false, mainLaunches = 0, nativeLaunches = 0;
  const original = new Error("controlled replacement target observation failure");
  const provider = createProfileOnboardingDuoProvider({ browserRoots: createBrowserRoots(machine), browserRoot,
    extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000,
    focus: { async captureRelay() { if (failCapture) throw original; return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected Return"); } },
    launcher: { async launch(input) {
      const native = input.nativeOnly === true;
      const context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true, ownedProcess: process => {
        processes.push({ process, native });
        input.ownedProcess?.({ exited: () => process.exited(), onExit: callback => process.onExit(callback), async stop(timeout, graceful) {
          if (native && nativeCloseRefused && graceful) throw new Error("controlled replacement native stop refused");
          await process.stop(timeout, graceful);
        } });
      } });
      if (native) nativeLaunches++;
      else {
        mainLaunches++; await context.route("https://**/*", route => route.abort());
        if (failReplacement) {
          nativeCloseRefused = phase === "unproved-setup";
          const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
            ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
          await worker.evaluate(() => {
            const owner: unknown = Reflect.get(globalThis, "relayOnboarding");
            if (typeof owner !== "object" || owner === null) throw new Error("fixture broker required");
            Reflect.set(globalThis, "relayOnboarding", { ...owner, browserInstall() { throw new Error("controlled replacement setup failure"); } });
          });
        }
      }
      return context;
    } },
  });
  const runtime = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, onboardingDuo: { ...provider,
      async start(_attempt, _bind, report) { await report(new ProfileOnboardingDuoProviderError("unknown", "worker", phase === "foreign" ? foreign : undefined)); },
    } });
  const base = `http://127.0.0.1:${runtime.port}`;
  let credential: string | undefined, failure: unknown;
  const post = (path: string, body: unknown, session = credential) => fetch(`${base}/api/v1/profile/${path}`, { method: "POST", headers: {
    origin: base, "content-type": "application/json", ...(session === undefined ? {} : { "x-relay-session": session }) }, body: JSON.stringify(body) });
  try {
    const signup = await post("sign-up", withFixtureUcpath({ firstName: "Synthetic", lastName: "Recovery", email: "synthetic-recovery@ucsd.edu", password: "synthetic-recovery-password" }));
    const draft = PublicProfileStateSchema.parse(await signup.json()); assert.equal(draft.state, "onboarding"); if (draft.state !== "onboarding") throw new Error("draft required");
    credential = signup.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const call = (action: string, extra = {}) => post(`onboarding/${action}`, { operationId: draft.operationId, ...extra });
    assert.equal((await call("duo/start", { method: "key" })).status, 200);
    const operationPath = join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`);
    const readOperation = () => SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
    const old = readOperation().onboarding?.attempts[0]; assert.ok(old); assert.equal(old.state, "unknown");
    const state = PublicProfileStateSchema.parse(await (await fetch(`${base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
    assert.equal(state.state, "onboarding"); if (state.state !== "onboarding") throw new Error("current draft required");
    const request = { operationId: draft.operationId, generation: state.browser.generation };
    const failsBeforeLaunch = phase === "prelaunch" || phase === "foreign";
    failCapture = failsBeforeLaunch; failReplacement = !failCapture;
    const reopened = await post("onboarding/duo/reopen", request); assert.equal(reopened.status, 409);
    assert.deepEqual(await reopened.json(), { state: "refused", code: phase === "unproved-setup" ? "BROWSER_CLOSURE_UNPROVED" : "DUO_SETUP_OPEN_FAILED" });
    assert.ok(processes[0]?.process.exited()); assert.ok(nativeLaunches >= 1);
    const verifyRetainedAttempt = () => {
      const retained = readOperation().onboarding?.attempts[0]; assert.ok(retained);
      assert.equal(retained.attemptId, old.attemptId); assert.equal(retained.state, "unknown"); assert.deepEqual(retained.failure, old.failure);
      assert.equal(readOperation().onboarding?.abort, undefined); assert.equal(readOperation().onboarding?.finish, undefined);
      return retained;
    };
    const retained = verifyRetainedAttempt();
    const rejectCancelUntilClosure = async () => {
      const held = readFileSync(operationPath);
      const refused = await call("cancel"); assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
      assert.equal((await call("complete")).status, 409); assert.deepEqual(readFileSync(operationPath), held);
      assert.deepEqual(machine.readProfileRegistry().profiles, []);
      if (phase === "foreign") await foreignProof.prove(async () => {});
      else {
        nativeCloseRefused = false; failReplacement = false; failCapture = true;
        const current = provider.browserState?.(draft.operationId); assert.ok(current);
        const failedOpen = await post("onboarding/duo/reopen", { ...request, generation: current.generation });
        assert.equal(failedOpen.status, 409); assert.deepEqual(await failedOpen.json(), { state: "refused", code: "DUO_SETUP_OPEN_FAILED" });
      }
    };
    if (phase === "unproved-setup" || phase === "foreign") await rejectCancelUntilClosure();
    const launches = mainLaunches;
    const cancelled = await call("cancel"); assert.equal(cancelled.status, 200); assert.deepEqual(await cancelled.json(), { state: "signed-out" });
    assert.ok(retained.providerClosedAt, "old closure was recorded before Cancel, independently of replacement opening");
    assert.equal(mainLaunches, launches); assert.equal(mainLaunches, failsBeforeLaunch ? 1 : 2);
    assert.ok(processes.every(entry => entry.process.exited())); assert.deepEqual(machine.readProfileRegistry().profiles, []);
  } catch (error) { failure = error; }
  finally {
    await stopRecoveryFixture(processes, async () => { await runtime.stop(); machine.release(); }, failure, "native-failed-replacement-control");
  }
});
