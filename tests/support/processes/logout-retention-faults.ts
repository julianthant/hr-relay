import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { DatabaseSync } from "node:sqlite";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import type { LogoutRetentionWorld } from "./logout-retention-cases.js";
import { forkLogoutRetentionChild, observeLogoutPublication } from "./logout-retention-fault-hooks.js";
import { contains } from "./source-retention-assertions.js";
import { OldBuildRuntimeArtifactsError } from "../../../src/backend/storage/admission/process-root.js";

const retainedOwners = new Set<object>();

function prepareFaultLogout(world: LogoutRetentionWorld) {
  const { operations, fields, runtime } = world;
  const cold = fs.readdirSync(operations).some(name => name.endsWith(".json"));
  const active = cold ? undefined : runtime.storage.session.signIn(fields);
  if (active !== undefined && active.state !== "active") throw new Error("logout fixture sign-in refused");
  const context = active?.state === "active" ? runtime.storage.selectedContext(active.token) : undefined;
  const settings = context?.settings.read().record;
  const browserRoot = context !== undefined && settings !== undefined
    ? context.resolveSettings(settings.settings).config.paths.browserProfileRoot : undefined;
  const publication = observeLogoutPublication(world, cold);
  const startLogout = async () => {
    if (cold) {
      const authorized = runtime.storage.session.authorizeLogoutContinuation(fields);
      assert.equal(authorized.state, "authorized"); if (authorized.state !== "authorized") throw new Error("cold fault verifier refused");
      assert.equal(authorized.resume().state, "cancelling");
    } else {
      assert.ok(active?.state === "active" && context !== undefined);
      await runtime.logout.drainForLogout(active.token);
      assert.equal(runtime.storage.session.logOut(active.token, { at: fields.at }).state, "cancelling");
      assert.throws(() => context.protectedSecrets.read()); assert.throws(() => runtime.storage.selectedContext(active.token));
    }
  };
  return { browserRoot, publication, startLogout };
}

export async function runLogoutFaultCase(world: LogoutRetentionWorld) {
  const { scenario, workspace, profileId, root } = world;
  const { browserRoot, publication, startLogout } = prepareFaultLogout(world);
  if (scenario === "logout-browser-busy" || scenario === "logout-browser-unproved") return proveBrowserClosureRefusal(world, startLogout);
  const liveProcess = await forkLogoutRetentionChild(world);
  await using _nestedProcessClosure = { async [Symbol.asyncDispose]() {
    if (liveProcess === undefined) return;
    if (liveProcess.child.exitCode === null && liveProcess.child.signalCode === null) assert.equal(liveProcess.child.kill("SIGTERM"), true);
    await liveProcess.closed; assert.equal(liveProcess.child.connected, false); assert.equal(liveProcess.diagnostics.stderrBytes, 0);
  } };
  let observationRefused = false;
  if (scenario !== "logout-snapshot-disposal") await startLogout();
  if (scenario === "logout-process-root-copy") fs.writeFileSync(join(workspace, rebuildRuntimeIsolation.processLockRoot, "unexpected-copy"), "synthetic", { mode: 0o600 });
  if (scenario === "logout-unknown-copy") fs.writeFileSync(join(root, "profiles", profileId, "unexpected-copy"), "synthetic", { mode: 0o600 });
  if (scenario === "logout-process-observation") {
    const kill = process.kill.bind(process);
    const observed = liveProcess?.child.pid; assert.ok(observed);
    process.kill = (pid, signal) => { if (pid === observed && signal === 0) { observationRefused = true; throw new Error("synthetic OS process observation unavailable"); } return kill(pid, signal); };
  }
  if (scenario === "logout-snapshot-disposal") return proveSnapshotDisposalRefusal(world, startLogout);
  await proveLogoutBoundary({ world, browserRoot, liveProcess, observationRefused: () => observationRefused, publication });
}

function installSnapshotDisposalRefusal() {
  const open = fs.openSync, remove = fs.rmSync;
  const injected = new Error("synthetic logout snapshot disposal refusal");
  let snapshot: string | undefined, source: string | undefined, identity: ReturnType<typeof fs.lstatSync> | undefined, bytes: Buffer | undefined;
  let nativeInspection = false, nativeClosed = false, disposals = 0;
  fs.openSync = (...args) => {
    const descriptor = open(...args);
    if (source === undefined && typeof args[0] === "string" && args[0].includes(`${sep}relay-readonly-authority-`)
      && args[0].endsWith(`${sep}authority.sqlite`) && new Error().stack?.includes("capturePendingLogoutSnapshot")) {
      source = args[0]; snapshot = dirname(source); identity = fs.fstatSync(descriptor); bytes = fs.readFileSync(source);
    }
    return descriptor;
  };
  const prepare = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare.value; assert.ok(prepare);
  DatabaseSync.prototype.prepare = function (this: InstanceType<typeof DatabaseSync>, ...args) {
    if (source !== undefined && args[0] === "PRAGMA quick_check(1)"
      && prepare.call(this, "PRAGMA database_list").all().some(row => row.file === source)) {
      assert.equal(prepare.call(this, "PRAGMA quick_check(1)").get()?.quick_check, "ok"); nativeInspection = true;
    }
    return prepare.apply(this, args);
  };
  const nativeClose = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).close.value; assert.ok(nativeClose);
  DatabaseSync.prototype.close = function (this: InstanceType<typeof DatabaseSync>) {
    const owned = source !== undefined && prepare.call(this, "PRAGMA database_list").all().some(row => row.file === source);
    nativeClose.call(this); if (owned) { assert.equal(nativeInspection, true); nativeClosed = true; }
  };
  fs.rmSync = (target, options) => {
    if (snapshot !== undefined && String(target) === snapshot) {
      assert.equal(nativeInspection, true); assert.equal(nativeClosed, true); disposals++; throw injected;
    }
    remove(target, options);
  };
  syncBuiltinESMExports();
  return { injected, inspect: () => ({ snapshot, source, identity, bytes, nativeInspection, nativeClosed, disposals }) };
}

type LogoutBoundary = {
  world: LogoutRetentionWorld;
  browserRoot: string | undefined;
  liveProcess: Awaited<ReturnType<typeof forkLogoutRetentionChild>>;
  observationRefused: () => boolean;
  publication: ReturnType<typeof observeLogoutPublication>;
};

async function proveLogoutBoundary({ world, browserRoot, liveProcess, observationRefused, publication }: LogoutBoundary) {
  const { scenario, profileId, root, controller, runtime, machine, operationPath, retainedRegistry, readOperation } = world;
  if (scenario === "logout-browser-root") { assert.ok(browserRoot); fs.symlinkSync(join(root, "profiles", profileId, "credentials"), browserRoot, "dir"); }
  if (scenario === "logout-key-replacement") {
    const key = join(root, "machine", "credential-keys", `${profileId}.json`);
    fs.renameSync(key, `${key}.retained`); fs.copyFileSync(`${key}.retained`, key);
    const head = z.looseObject({ generation: z.number().int().positive() }).parse(JSON.parse(fs.readFileSync(key, "utf8")));
    fs.writeFileSync(key, JSON.stringify({ ...head, generation: head.generation + 1 }), { mode: 0o600 });
  }
  if (["logout-unknown-copy", "logout-live-process", "logout-browser-root", "logout-key-replacement", "logout-process-observation", "logout-process-root-copy", "logout-exited-process"].includes(scenario)) {
    const oldBuild = ["logout-live-process", "logout-process-observation", "logout-process-root-copy", "logout-exited-process"].includes(scenario);
    await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), error => hasUnprovedSourceClosure(error)
      && (!oldBuild || error instanceof AuthoritySourceClosureUnprovedError && error.cause instanceof OldBuildRuntimeArtifactsError));
    assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
    assert.equal(fs.existsSync(operationPath()), true); controller.assertHeld();
    assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
    await assert.rejects(runtime.logout.close(), error => hasUnprovedSourceClosure(error));
    await assert.rejects(controller.close(), error => hasUnprovedSourceClosure(error)); controller.assertHeld();
    if (scenario === "logout-process-observation") assert.equal(observationRefused(), false);
    if (scenario === "logout-key-replacement") {
      const key = join(root, "machine", "credential-keys", `${profileId}.json`);
      fs.renameSync(`${key}.retained`, key);
      assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
    }
    if (liveProcess !== undefined) {
      assert.equal(liveProcess.child.kill("SIGTERM"), true); assert.deepEqual(await liveProcess.closed, [null, "SIGTERM"]);
      assert.equal(liveProcess.child.connected, false); assert.equal(liveProcess.diagnostics.stderrBytes, 0);
    }
    process.send?.({ scenario, assertionsComplete: true }); return;
  }
  if (scenario === "logout-writer-close") {
    await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), error => hasUnprovedSourceClosure(error));
    assert.equal(publication.closeInjected, true); assert.equal(readOperation().settlement?.phase, "commit-intent");
    assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
    assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
    await assert.rejects(runtime.logout.close(), error => hasUnprovedSourceClosure(error));
    await assert.rejects(controller.close(), error => hasUnprovedSourceClosure(error)); controller.assertHeld();
    assert.equal(fs.existsSync(operationPath()), true); process.send?.({ scenario, assertionsComplete: true }); return;
  }
  await runtime.logout.awaitClosurePreparation(profileId);
  if (scenario === "logout-unknown") return proveUnknownLogout(world);
  assert.fail("logout fault boundary was not reached");
}

function proveUnknownLogout({ scenario, workspace, nonce, profileId, operationPath, readOperation, machine, runtime, retainedRegistry }: LogoutRetentionWorld) {
  const operation = readOperation(); assert.equal(operation.settlement?.phase, "done");
  const source = z.object({ nonce: z.uuid(), runId: z.uuid(), workerId: z.string(), processId: z.number().int(), intent: z.unknown() })
    .parse(JSON.parse(fs.readFileSync(join(workspace, `.logout-source-${nonce}.json`), "utf8")));
  assert.equal(source.nonce, nonce); assert.ok(source.intent);
  const owner = machine.profiles.admitProfileSettlement(operation.operationId);
  const facts = AuthorityDatabase.stopped.readProfileMaintenanceInventory(owner);
  assert.deepEqual(facts.writeIntents.find(intent => "runId" in intent && intent.runId === source.runId), source.intent);
  assert.equal(facts.runs.find(run => run.envelope.runId === source.runId)?.lifecycle.state, "parked-write");
  const operationBytes = fs.readFileSync(operationPath());
  assert.equal(runtime.storage.session.resumeLogout(operation.operationId).state, "cancelling");
  assert.deepEqual(AuthorityDatabase.stopped.readProfileMaintenanceInventory(owner), facts);
  assert.deepEqual(fs.readFileSync(operationPath()), operationBytes);
  assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
  owner.release(); process.send?.({ scenario, assertionsComplete: true }); return;
}

async function proveBrowserClosureRefusal({ scenario, profileId, root, controller, runtime, machine, readOperation, retainedRegistry }: LogoutRetentionWorld, startLogout: () => Promise<void>) {
  const { profileBrowserClosure } = await import("../../../src/backend/runtime/browser/profile-browser-closure.js");
  const { BrowserProfileStillClosingError } = await import("../../../src/workflow-kit/session.js");
  const { NativeBrowserClosureUnprovedError } = await import("../../../src/backend/runtime/browser/native-browser.js");
  const refusal = scenario === "logout-browser-busy" ? new BrowserProfileStillClosingError(new Error("synthetic native busy"))
    : new NativeBrowserClosureUnprovedError([new Error("synthetic native close unproved")]);
  let probes = 0;
  profileBrowserClosure.probeClosed = async (profiles, _timing, { owner }) => {
    probes++; assert.deepEqual(profiles, []); assert.ok(owner instanceof RuntimeAdmission);
    assert.equal(owner.stateRoot, join(root, "profiles", profileId));
    assert.equal(owner.lifetime, controller);
    assert.deepEqual(owner.logout.assertPendingLogoutSettlementDatabase(join(owner.stateRoot, "state.db")), readOperation());
    throw refusal;
  };
  await startLogout();
  await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), error => hasUnprovedSourceClosure(error) && contains(error, refusal));
  assert.equal(probes, 1);
  const operation = readOperation(); assert.equal(operation.settlement, undefined);
  assert.equal("commandId" in operation, false); assert.equal("writeId" in operation, false); assert.equal("expectedRevision" in operation, false);
  assert.throws(() => runtime.storage.session.resumeLogout(operation.operationId), error => hasUnprovedSourceClosure(error) && contains(error, refusal));
  assert.equal(fs.existsSync(join(root, "machine", "erasures", `${profileId}.json`)), false);
  assert.throws(() => runtime.storage.session.close(), error => hasUnprovedSourceClosure(error) && contains(error, refusal));
  assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
  await assert.rejects(runtime.logout.close()); await assert.rejects(controller.close()); controller.assertHeld();
  assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
  process.send?.({ scenario, assertionsComplete: true }); return;
}

async function proveSnapshotDisposalRefusal({ scenario, workspace, profileId, runtime, machine, controller, operationPath, retainedRegistry }: LogoutRetentionWorld, startLogout: () => Promise<void>) {
  const { injected, inspect } = installSnapshotDisposalRefusal();
  await startLogout();
  await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), error => hasUnprovedSourceClosure(error) && contains(error, injected));
  const { snapshot, source, identity, bytes, nativeInspection, nativeClosed, disposals } = inspect();
  assert.ok(snapshot && source && identity && bytes); assert.equal(source, join(snapshot, "authority.sqlite"));
  assert.equal(nativeInspection, true); assert.equal(nativeClosed, true); assert.equal(disposals, 1);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(runtime.logout.close(), error => hasUnprovedSourceClosure(error) && contains(error, injected));
    assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error) && contains(error, injected));
    assert.throws(() => machine.machine.beginOfflineMaintenance(), error => hasUnprovedSourceClosure(error) && contains(error, injected));
      assert.throws(() => RuntimeAdmission.issue.acquireMachine(workspace, "shared", controller), error => hasUnprovedSourceClosure(error) && contains(error, injected));
    await assert.rejects(controller.close(), error => hasUnprovedSourceClosure(error) && contains(error, injected)); controller.assertHeld();
    const { RuntimeAlreadyRunningError } = await import("../../../src/backend/storage/admission/lifetime-lock.js");
    await assert.rejects(async () => { const successor = await RuntimeLifetimeLock.acquire(controller.port); retainedOwners.add(successor); }, RuntimeAlreadyRunningError);
    assert.deepEqual(fs.readFileSync(source), bytes);
    const observed: fs.Stats = fs.lstatSync(source); assert.deepEqual([observed.dev, observed.ino], [identity.dev, identity.ino]); assert.equal(inspect().disposals, 1);
    assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
    assert.equal(fs.existsSync(operationPath()), true); controller.assertHeld();
  }
  process.send?.({ ownedSnapshot: snapshot }); process.send?.({ scenario, assertionsComplete: true }); return;
}
