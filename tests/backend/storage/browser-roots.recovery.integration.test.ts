import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, existsSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { chromium as playwrightChromium, type BrowserContext } from "playwright";
import { it, vi } from "vitest";
import { BrowserRootUnavailableError, createBrowserRoots, profileReservations } from "../../../src/backend/storage/browser-roots.js";
import { BrowserRootsSchema, WORKFLOW_BROWSER_DIRECTORY } from "../../../src/backend/storage/browser-root-contract.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery, hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { createNativeBrowserProbe, DEFAULT_BROWSER_LAUNCHER } from "../../../src/backend/runtime/browser/native-browser.js";
import { createParentLoginMutex } from "../../../src/backend/runtime/browser/parent-login-mutex.js";
import { createTimeoutDeadlineScheduler } from "../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { workflowChromium } from "../../../src/backend/runtime/browser/workflow-browser-chromium.js";
import { createWorkflowBrowserServer } from "../../../src/backend/runtime/browser/workflow-browser-server.js";
import { createSharedCdpPipe } from "../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { reconcileExitEffects } from "../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import { SignUpOperationSchema } from "../../../src/models/profiles/profile.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { FINGERPRINT, settleAll, workerPipe } from "../../support/helpers/backend/workflow-browser-host.js";
import { member, running, world } from "../../support/helpers/backend/worker-pool-world.js";
import { fixtureDuoSigningSource } from "../../support/helpers/browser/duo-signing.js";
import { protectedSecretSource } from "../../support/helpers/protected-secret-source.js";

it.each(["missing", "invalid"] as const)("settles worker exit and admits another start after a %s Chromium executable", async failure => {
  const f = await createBoundProfileFixture(), clock = systemClock;
  const executable = vi.spyOn(playwrightChromium, "executablePath")
    .mockReturnValue(failure === "missing" ? join(f.stateRoot, "missing-chromium", "chrome") : "\0");
  const defaults = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
  const config = { ...defaults, features: { ...defaults.features, duoWebAuthn: false },
    paths: { ...defaults.paths, browserProfileRoot: join(f.stateRoot, "browser-profiles") } };
  const server = createWorkflowBrowserServer({ admission: f.admission, config, clock, scheduler: createTimeoutDeadlineScheduler(clock),
    duo: fixtureDuoSigningSource(), secrets: protectedSecretSource(), acquireLogin: createParentLoginMutex(),
    leases: { get: () => undefined }, authorize: () => ({ config, identity: "synthetic-claim" }), onFault() {} });
  const directory = join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY);
  const child = workerPipe(server), w = world();
  child.raw();
  let completed = false;
  try {
    const { port } = await running(w);
    port.port.reconcileExit = () => reconcileExitEffects(child.release(), undefined);
    const refused = await child.request({ type: "open", system: "onbase", browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: directory });
    child.kill();
    port.exit(1, null);
    await settleAll();
    assert.equal(w.pool.snapshot()[0]?.exit?.settlement, "settled");
    assert.equal(w.settled.length, 1);
    assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "unavailable");
    assert.equal(profileReservations.has(directory), false);
    const root = createBrowserRoots(f.admission).inventory().roots.find(row => row.owner.kind === "workflow-host");
    assert.equal(root?.launch.state, "closed");
    const { view } = await running(w);
    assert.equal(view.state, "running");
    assert.equal(w.ports.length, 2);
    await server.close();
    completed = true;
  } finally {
    executable.mockRestore();
    await f.close().then(undefined, (error: unknown) => { if (completed || !hasUnprovedSourceClosure(error)) throw error; });
  }
});

for (const foreign of [false, true]) it(`recovers only the exact owned nested native source under real registry/lifetime custody (foreign=${foreign})`, async () => {
  const f = await createBoundProfileFixture({ pending: "onboarding" });
  const operations = join(f.machine.stateRoot, "machine", "operations"), name = readdirSync(operations).find(name => name.endsWith(".json")); assert.ok(name);
  const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(join(operations, name), "utf8"))); assert.ok(operation.onboarding);
  const roots = createBrowserRoots(f.machine), launch = roots.beginSignupLaunch({ profileId: operation.profileId,
    profileRoot: join(f.machine.stateRoot, "browsers", "onboarding"), credentialFingerprint: null,
    owner: { kind: "signup", operationId: operation.operationId, accountId: operation.onboarding.accountId, providerGeneration: operation.onboarding.generation } });
  mkdirSync(launch.input.profileDirectory, { recursive: true, mode: 0o700 }); launch.opened(); launch.closing(); launch.closed();
  let foreignFailure: unknown = new AuthoritySourceClosureUnprovedError([new Error("foreign native owner")]);
  let foreignCanStop = false, foreignStops = 0;
  const foreignProbe = createNativeBrowserProbe({ clock: systemClock, signal: new AbortController().signal, closeProofMs: 100, launchTimeoutMs: 100,
    launcher: { async launch(input) {
      let exited = false;
      const listeners: (() => void)[] = [];
      input.ownedProcess?.({ exited: () => exited, onExit() {}, async stop() {
        foreignStops++; if (!foreignCanStop) throw new Error("foreign native process remained live");
        exited = true; for (const listener of listeners) listener();
      } });
      return { pages: () => [], on(_event: string, listener: () => void) { listeners.push(listener); } } as unknown as BrowserContext;
    } } });
  if (foreign) await assert.rejects(foreignProbe.probe(launch.input.profileRoot, launch.input.profileDirectory), error => { foreignFailure = error; return true; });
  let canStop = false, stops = 0, probes = 0, current = true, revokeAfterStop = false, failFreshProbe = true;
  const probe = createNativeBrowserProbe({ clock: systemClock, signal: new AbortController().signal, closeProofMs: 100, launchTimeoutMs: 100,
    launcher: { async launch(input) {
      const probeNumber = ++probes;
      let exited = false;
      const listeners: (() => void)[] = [];
      const context = { pages: () => [], async close() { if (!canStop) throw foreign ? new AggregateError([new Error("synthetic native stop refused"), foreignFailure]) : new Error("synthetic native stop refused"); for (const callback of listeners) callback(); }, on(_event: string, callback: () => void) { listeners.push(callback); } } as unknown as BrowserContext;
      input.ownedProcess?.({ exited: () => exited, onExit() {}, async stop() {
        stops++; if (probeNumber === 2 && failFreshProbe) throw new Error("new owned native source failed");
        if (!canStop) throw foreign ? new AggregateError([new Error("synthetic native stop refused"), foreignFailure]) : new Error("synthetic native stop refused");
        exited = true; for (const callback of listeners) callback(); if (revokeAfterStop) current = false;
      } });
      return context;
    } } });
  const assertCurrent = () => { if (!current) throw new Error("expired recovery request"); };
  const remove = () => roots.withUnused(launch.input.profileDirectory, probe, async ({ remove }) => { assertCurrent(); remove(); }, launch.input);
  try {
    let retained: unknown;
    await assert.rejects(remove(), error => { retained = error; return true; });
    assert.equal(probes, 1); assert.throws(() => roots.inventory());
    await probe.recoverOwned?.(retained, join(launch.input.profileDirectory, "foreign"), assertCurrent);
    assert.throws(() => roots.inventory()); assert.equal(stops, 1);
    await assert.rejects(launch.recover(probe, assertCurrent, remove)); assert.equal(probes, 1); assert.equal(stops, 2);
    canStop = true; revokeAfterStop = true;
    await assert.rejects(launch.recover(probe, assertCurrent, remove), /expired recovery request/);
    assert.equal(probes, 1); assert.equal(existsSync(launch.input.profileDirectory), true); assert.throws(() => roots.inventory());
    current = true; revokeAfterStop = false;
    if (foreign) {
      await assert.rejects(launch.recover(probe, assertCurrent, remove));
      assert.equal(probes, 1, "foreign source remains fenced after owned physical closure");
      assert.equal(foreignStops, 1, "a different probe factory cannot stop this exact same-path foreign resource");
      foreignCanStop = true;
      await foreignProbe.recoverOwned?.(foreignFailure, launch.input.profileDirectory, assertCurrent);
      assert.equal(foreignStops, 2);
    }
    await assert.rejects(launch.recover(probe, assertCurrent, remove));
    assert.equal(probes, 2); assert.throws(() => roots.inventory());
    await assert.rejects(launch.recover(probe, assertCurrent, remove));
    assert.equal(probes, 2, "a newly failed owned source must close before another native acquisition");
    failFreshProbe = false;
    await launch.recover(probe, assertCurrent, remove);
    assert.equal(probes, 3); assert.equal(existsSync(launch.input.profileDirectory), false); assert.deepEqual(roots.inventory().roots, []);
    if (foreign) assert.equal(foreignStops, 2, "later owned retries cannot touch the foreign resource");
    f.lifetime.assertSourceCustody(); f.machine.browserRegistry.assertBrowserRegistryCustody();
  } finally { await f.close(); }
});

it("keeps a workflow-host launch unknown until native closure is proved, then closes that exact reserved launch", async () => {
  const f = await createBoundProfileFixture(), clock = systemClock;
  const unrelated = await RuntimeLifetimeLock.acquire(0), unrelatedRecovery = createBrowserSourceRecovery();
  const unrelatedFailure = new AuthoritySourceClosureUnprovedError([new Error("synthetic unrelated source remains open")]);
  unrelated.retainSourceClosure(unrelatedFailure);
  unrelatedRecovery.retain(unrelatedFailure);
  let permitStop = false, refuseProbeStop = true, stops = 0, launches = 0;
  const mock = vi.spyOn(DEFAULT_BROWSER_LAUNCHER, "launch").mockImplementation(async input => {
    const listeners: (() => void)[] = [];
    const original = ++launches === 1;
    let exited = false;
    const close = () => { for (const listener of listeners) listener(); };
    input.sharedPipe?.(createSharedCdpPipe({ send() {}, close() {} }));
    input.ownedProcess?.({ exited: () => exited, onExit() {}, async stop(_deadlineMs, graceful) {
      if (original) stops++;
      if (original && !permitStop) throw new Error("synthetic native stop refusal");
      if (!original && graceful && refuseProbeStop) { refuseProbeStop = false; throw new Error("synthetic probe stop refusal"); }
      exited = true;
      close();
    } });
    return { pages: () => [], on(_event: string, listener: () => void) { listeners.push(listener); }, async close() { close(); } } as unknown as BrowserContext;
  });
  const defaults = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
  const config = { ...defaults, features: { ...defaults.features, duoWebAuthn: false },
    paths: { ...defaults.paths, browserProfileRoot: join(f.stateRoot, "browser-profiles") } };
  const chromium = workflowChromium({ admission: f.admission, config, clock, scheduler: createTimeoutDeadlineScheduler(clock),
    secrets: protectedSecretSource(), duo: fixtureDuoSigningSource() });
  const directory = chromium.profileDirectory("shared");
  const registryPath = join(f.machine.stateRoot, "machine", "browser-roots.json");
  const row = () => BrowserRootsSchema.parse(JSON.parse(readFileSync(registryPath, "utf8"))).roots.find(root => root.owner.kind === "workflow-host");
  try {
    const browser = await chromium.launch("headless", config, "shared");
    const opened = row()?.launch;
    assert.equal(opened?.state, "open");
    await assert.rejects(browser.close(), hasUnprovedSourceClosure);
    assert.deepEqual(row()?.launch, { ...opened, state: "unknown" });
    assert.equal(profileReservations.has(directory), true);
    await assert.rejects(browser.close(), hasUnprovedSourceClosure);
    assert.deepEqual(row()?.launch, { ...opened, state: "unknown" });
    assert.equal(profileReservations.has(directory), true);
    permitStop = true;
    const originalDirectory = `${directory}-original`;
    renameSync(directory, originalDirectory);
    mkdirSync(directory, { mode: 0o700 });
    await assert.rejects(browser.close(), BrowserRootUnavailableError);
    assert.equal(stops, 2);
    assert.deepEqual(row()?.launch, { ...opened, state: "unknown" });
    rmdirSync(directory);
    renameSync(originalDirectory, directory);
    await assert.rejects(browser.close(), hasUnprovedSourceClosure);
    assert.deepEqual(row()?.launch, { ...opened, state: "unknown" });
    assert.equal(profileReservations.has(directory), true);
    await browser.close();
    assert.equal(stops, 3);
    assert.deepEqual(row()?.launch, { ...opened, state: "closed" });
    assert.equal(profileReservations.has(directory), false);
    assert.equal(existsSync(directory), true);
    assert.equal(createBrowserRoots(f.admission).inventory().roots.find(root => root.owner.kind === "workflow-host")?.launch.state, "closed");
    assert.throws(() => { unrelated.assertSourceCustody(); }, error => error === unrelatedFailure);
  } finally {
    mock.mockRestore();
    await Promise.all([f.close(), unrelatedRecovery.prove(() => unrelated.close())]);
  }
});

it.each(["synthetic launch refusal", "Opening in existing browser session."])(
  "recovers the live child of a failed workflow launch through worker Retry (%s)", async diagnostic => {
    const f = await createBoundProfileFixture(), clock = systemClock;
    let permitStop = false, refuseProbe = true, launches = 0, capturedStops = 0, completed = false;
    const mock = vi.spyOn(DEFAULT_BROWSER_LAUNCHER, "launch").mockImplementation(async input => {
      const original = ++launches === 1, listeners: (() => void)[] = [];
      let exited = false;
      const close = () => { for (const listener of listeners) listener(); };
      input.ownedProcess?.({ exited: () => exited, onExit() {}, async stop(_deadline, graceful) {
        if (original) {
          capturedStops++;
          if (!permitStop) throw new Error("synthetic captured stop refusal");
        } else if (graceful && refuseProbe) { refuseProbe = false; throw new Error("synthetic probe stop refusal"); }
        exited = true;
        close();
      } });
      if (original) throw new Error(diagnostic);
      return { pages: () => [], on(_event: string, listener: () => void) { listeners.push(listener); }, async close() { close(); } } as unknown as BrowserContext;
    });
    const defaults = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
    const config = { ...defaults, features: { ...defaults.features, duoWebAuthn: false },
      paths: { ...defaults.paths, browserProfileRoot: join(f.stateRoot, "browser-profiles") } };
    const scheduler = createTimeoutDeadlineScheduler(clock), duo = fixtureDuoSigningSource();
    const server = createWorkflowBrowserServer({ admission: f.admission, config, clock, scheduler, duo,
      secrets: protectedSecretSource(), acquireLogin: createParentLoginMutex(), leases: { get: () => undefined },
      authorize: () => ({ config, identity: "synthetic-claim" }), onFault() {} });
    const directory = join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY);
    const registry = join(f.machine.stateRoot, "machine", "browser-roots.json");
    const row = () => BrowserRootsSchema.parse(JSON.parse(readFileSync(registry, "utf8"))).roots.find(root => root.owner.kind === "workflow-host");
    const child = workerPipe(server);
    child.raw();
    let settled = 0;
    const w = world({ settle: () => { settled++; } });
    try {
      const { port } = await running(w);
      port.port.reconcileExit = () => reconcileExitEffects(child.release(), undefined);
      const refused = await child.request({ type: "open", system: "onbase", browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: directory });
      assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
      const unknown = row()?.launch;
      assert.equal(unknown?.state, "unknown");
      assert.equal(profileReservations.has(directory), true);
      child.kill();
      port.exit(1, null);
      await settleAll();
      assert.equal(w.pool.snapshot()[0]?.exit?.settlement, "failed");
      await assert.rejects(w.pool.start(member), { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
      assert.equal(settled, 0);
      assert.equal(w.ports.length, 1);
      const attempted = capturedStops, originalDirectory = `${directory}-original`;
      permitStop = true;
      renameSync(directory, originalDirectory);
      mkdirSync(directory, { mode: 0o700 });
      await assert.rejects(w.pool.start(member), { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
      assert.equal(capturedStops, attempted);
      assert.deepEqual(row()?.launch, unknown);
      rmdirSync(directory);
      renameSync(originalDirectory, directory);
      await assert.rejects(w.pool.start(member), { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
      assert.equal(capturedStops, attempted + 1);
      assert.deepEqual(row()?.launch, unknown);
      assert.equal(profileReservations.has(directory), true);
      const peerRetry = child.release().then(() => "settled", () => "refused");
      const retry = w.pool.start(member).then(view => view.state, () => "refused");
      await settleAll();
      w.ports[1]?.ready();
      assert.equal(await retry, "running");
      assert.equal(await peerRetry, "settled");
      assert.equal(launches, 3);
      assert.equal(settled, 1);
      assert.deepEqual(row()?.launch, { ...unknown, state: "closed" });
      assert.equal(profileReservations.has(directory), false);
      assert.equal(existsSync(directory), true);
      await server.close();
      completed = true;
    } finally {
      mock.mockRestore();
      await f.close().then(undefined, (error: unknown) => { if (completed || !hasUnprovedSourceClosure(error)) throw error; });
    }
  });
