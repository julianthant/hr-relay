import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, onTestFinished, vi } from "vitest";
import * as fileIdentity from "../../../../src/backend/storage/file-identity.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";
import { shutdownBackupPendingBeforeLock, shutdownBackupPendingWithLock } from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock, RuntimeLifetimeLockReleasedError } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { addPendingShutdownBackup, hasPendingShutdownBackup, readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { noteWorkspaceStop, reportWorkspaceStop } from "../../../../src/backend/app/bootstrap/workspace-stop.js";
import { finishBackup, upgradeStoppedShutdownMarkers } from "../../../../src/backend/app/bootstrap/startup-maintenance.js";
import { completePendingShutdownBackup } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { assertRuntimeLifetimeHeld, runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { createAdmissionChildFixtures } from "../../../support/helpers/storage/admission-child-fixtures.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { isStartupProfileHeld } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../../src/backend/storage/maintenance/custody-availability.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { BOUND_FIXTURE_SIGN_IN, boundProfileCredentials, registerBoundProfile, unregisterBoundProfile } from "../../../support/helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../../support/helpers/backend/profile-session-world.js";
import { persistRegistry } from "../../../support/helpers/backend/historical-profile.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";

type ChildProcess = Parameters<typeof createAdmissionChildFixtures>[0][number];

it("waits for the pending backup rewrite while its publisher still holds the lifetime lock", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-publication-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const people = ["00000000-0000-4000-8000-000000000001"];
  const replace = privatePaths.replacePrivateFile;
  try {
    writePendingShutdownBackup(workspace, people, true);
    assert.equal(shutdownBackupPendingBeforeLock(workspace), false);
    const publish = vi.spyOn(privatePaths, "replacePrivateFile").mockImplementationOnce((source, target) => {
      lifetime.assertHeld();
      assert.equal(source, join(workspace, ".tracker", "control", "shutdown-backup.pending.json.stage"));
      assert.equal(shutdownBackupPendingBeforeLock(workspace), true);
      assert.throws(() => readPendingShutdownBackup(workspace), /stopped-upgrade-required/u);
      replace(source, target);
    });
    writePendingShutdownBackup(workspace, people);
    assert.equal(publish.mock.calls.length, 1);
    assert.equal(shutdownBackupPendingBeforeLock(workspace), true);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], people);
    removePendingShutdownBackup(workspace);
    assert.equal(shutdownBackupPendingBeforeLock(workspace), false);
  } finally {
    vi.restoreAllMocks();
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each([
  { next: "pending", eligible: true },
  { next: "stopping", eligible: false },
  { next: "malformed", eligible: undefined },
  { next: "removed", eligible: false },
  { next: "removed early", eligible: false },
  { next: "replaced early", eligible: true },
  { next: "invalid early", eligible: undefined },
  { next: "removed before open", eligible: false },
] as const)("rechecks $next debt during a launcher read", async ({ next, eligible }) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-publication-read-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const path = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
  const stage = path + ".stage";
  const people = ["00000000-0000-4000-8000-000000000001"];
  const bytes = next === "malformed" ? "{" : JSON.stringify({ people, ...(next === "stopping" ? { stopping: true } : {}) });
  try {
    writePendingShutdownBackup(workspace, people, next === "pending" || next === "replaced early" ? true : undefined);
    assert.equal(existsSync(stage), false);
    let published = false, pathReads = 0;
    const early = next.endsWith(" early"), beforeOpen = next === "removed before open";
    const original = fileIdentity.fileStatus(path);
    const publish = () => {
      lifetime.assertHeld();
      published = true;
      if (next.startsWith("removed")) rmSync(path);
      else if (next === "invalid early") {
        rmSync(path);
        mkdirSync(path);
      } else {
        privatePaths.writePrivateStage(stage, Buffer.from(bytes));
        privatePaths.replacePrivateFile(stage, path);
      }
    };
    const rejects = privatePaths.privatePathRejects;
    using _privacy = vi.spyOn(privatePaths, "privatePathRejects").mockImplementation((target, status, rule) => {
      const rejected = rejects(target, status, rule);
      if (beforeOpen && !published && target === path) publish();
      return rejected;
    });
    const status = fileIdentity.fileStatus;
    using _status = vi.spyOn(fileIdentity, "fileStatus").mockImplementation((target, absent?: true) => {
      if (!early && !beforeOpen && target === path && ++pathReads === 2) publish();
      return absent ? status(target, true) : status(target);
    });
    const descriptorStatus = fileIdentity.descriptorStatus;
    using _descriptor = vi.spyOn(fileIdentity, "descriptorStatus").mockImplementation(descriptor => {
      const opened = descriptorStatus(descriptor);
      if (early && !published && opened.dev === original.dev && opened.ino === original.ino) {
        publish();
        return descriptorStatus(descriptor);
      }
      return opened;
    });
    if (next === "malformed") assert.throws(() => shutdownBackupPendingBeforeLock(workspace), SyntaxError);
    else if (next === "invalid early") assert.throws(() => shutdownBackupPendingBeforeLock(workspace), /permissions or identity are invalid/u);
    else assert.equal(shutdownBackupPendingBeforeLock(workspace), eligible);
    assert.equal(published, true);
    assert.equal(existsSync(stage), false);
    if (next.startsWith("removed")) assert.equal(existsSync(path), false);
    else if (next === "invalid early") assert.equal(statSync(path).isDirectory(), true);
    else assert.equal(readFileSync(path, "utf8"), bytes);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("leaves stop notice inspection to held custody even during a pending backup", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "synthetic-debt-stop-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const notice = join(workspace, ".tracker", "control", "stop-incomplete");
  try {
    writePendingShutdownBackup(workspace, ["00000000-0000-4000-8000-000000000001"]);
    writeFileSync(notice, "malformed", { mode: 0o600 });
    using observe = vi.spyOn(fileIdentity, "fileStatus");
    assert.equal(shutdownBackupPendingBeforeLock(workspace), true);
    assert.equal(observe.mock.calls.some(([candidate]) => candidate === notice), false);
    assert.throws(() => shutdownBackupPendingWithLock(workspace, lifetime), /shutdown-marker-stop-invalid/u);
    assert.equal(readFileSync(notice, "utf8"), "malformed");
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("keeps live root custody valid while ordinary shutdown publishers use only control", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-consumers-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const control = join(workspace, ".tracker", "control");
  const data = join(workspace, ".tracker", "data");
  const people = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const notices: string[] = [];
  try {
    writePendingShutdownBackup(workspace, [people[0]], true);
    assert.equal(hasPendingShutdownBackup(workspace), false);
    addPendingShutdownBackup(workspace, [people[1]]);
    assert.equal(hasPendingShutdownBackup(workspace), true);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], people);
    assert.deepEqual(JSON.parse(readFileSync(join(control, "shutdown-backup.pending.json"), "utf8")), { people });
    const clear = noteWorkspaceStop(workspace, message => notices.push(message));
    assert.equal(typeof clear, "function");
    assert.equal(noteWorkspaceStop(workspace, message => notices.push(message)), undefined);
    assert.equal(existsSync(join(data, "stop-incomplete")), false);
    assert.equal(existsSync(join(data, "shutdown-backup.pending.json")), false);
    admission.assertLive();
    clear?.();
    assert.equal(existsSync(join(control, "stop-incomplete")), false);
    noteWorkspaceStop(workspace, message => notices.push(message));
    reportWorkspaceStop(workspace, message => notices.push(message));
    reportWorkspaceStop(workspace, message => notices.push(message));
    assert.deepEqual(notices, ["The last stop did not finish."]);
    removePendingShutdownBackup(workspace);
    assert.equal(readPendingShutdownBackup(workspace), undefined);
    admission.assertLive();
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["shutdown-backup.pending.json", "stop-incomplete"])("refuses ordinary debt access without consuming predecessor %s", async name => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-predecessor-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const source = join(workspace, ".tracker", "data", name);
  const bytes = name === "stop-incomplete" ? "" : '{"people":["00000000-0000-4000-8000-000000000001"]}';
  try {
    writeFileSync(source, bytes, { mode: 0o600 });
    assert.throws(() => readPendingShutdownBackup(workspace), /stopped-upgrade-required/u);
    assert.throws(() => writePendingShutdownBackup(workspace, ["00000000-0000-4000-8000-000000000002"]), /stopped-upgrade-required/u);
    assert.throws(() => removePendingShutdownBackup(workspace), /stopped-upgrade-required/u);
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(existsSync(join(workspace, ".tracker", "control", name)), false);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("retains a malformed current stop marker and refuses startup reporting", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-stop-invalid-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const stop = join(workspace, ".tracker", "control", "stop-incomplete");
  writeFileSync(stop, "invalid", { mode: 0o600 });
  const notices: string[] = [];
  try {
    assert.throws(() => reportWorkspaceStop(workspace, message => notices.push(message)), /stop-invalid/u);
    assert.equal(readFileSync(stop, "utf8"), "invalid");
    assert.deepEqual(notices, ["Relay could not check the last stop."]);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["backend", "launcher"] as const)("retains predecessor debt until both inherited owners close with %s first", async first => {
  const world = await createProfileSessionWorld("exclusive");
  const context = world.machine.readInstallationContext();
  assert.ok(context);
  const { workspace } = context;
  const lifetime = world.machine.lifetime;
  assert.ok(lifetime instanceof RuntimeLifetimeLock);
  const children: ChildProcess[] = [];
  const closures: Promise<unknown[]>[] = [];
  const { launch } = createAdmissionChildFixtures(children);
  const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
  const oldStop = join(workspace, ".tracker", "data", "stop-incomplete");
  const target = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
  const stop = join(workspace, ".tracker", "control", "stop-incomplete");
  const session = world.open();
  const registered = await world.signUp(session, {
    ...BOUND_FIXTURE_SIGN_IN, firstName: "Fixture", lastName: "Example", createdAt: "2026-10-15T20:00:00.000Z",
  });
  await session.close();
  createProfileRegistry(world.machine).advanceSession(null);
  world.machine.release();
  const person = registered.profileId;
  const latePerson = "00000000-0000-4000-8000-000000000002";
  const bytes = JSON.stringify({ people: [person] }) + "\n";
  const args = (id: string) => ["storage", "finish-shutdown-backup", workspace, id];
  const childSource = `
    import { WorkerRuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(process.argv[1]), () => process.exit(1));
    lifetime.assertHeld();
    process.on("message", message => {
      if (message !== "close") throw new Error("shutdown-publisher-command-invalid");
      lifetime.assertHeld();
      process.exit(0);
    });
    process.send({ state: "held" });
  `;
  const profileRoot = join(world.machineRoot, "profiles", person);
  const receipt = join(profileRoot, ".startup-inspection.json");
  const backupRoot = join(profileRoot, "backups", "authority");
  const manifests = () => existsSync(backupRoot)
    ? readdirSync(backupRoot).filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).sort() : [];
  let successor: ReturnType<typeof launch> | undefined;
  let successorLifetime: RuntimeLifetimeLock | undefined;
  try {
    rmSync(receipt, { force: true });
    const publishers = new Map<string, { child: ChildProcess; closed: Promise<unknown[]> }>();
    for (const name of ["backend", "launcher"]) {
      const peer = launch(childSource, String(lifetime.port));
      const closed = once(peer.child, "close");
      closures.push(closed);
      await lifetime.share(peer.child);
      lifetime.observeOwnedChildClosure(peer.child);
      assert.deepEqual(await peer.next(), { state: "held" });
      publishers.set(name, { child: peer.child, closed });
    }
    writeFileSync(source, bytes, { mode: 0o600 });
    writeFileSync(oldStop, "", { mode: 0o600 });
    const refused = async () => {
      await assertRuntimeLifetimeHeld(lifetime);
      assert.throws(() => upgradeStoppedShutdownMarkers(workspace, lifetime, true), /owned-children-unclosed/u);
      await assert.rejects(finishBackup(workspace, args(person), () => lifetime, completePendingShutdownBackup), /stopped-upgrade-required/u);
      assert.equal(readFileSync(source, "utf8"), bytes);
      assert.equal(readFileSync(oldStop, "utf8"), "");
      assert.equal(existsSync(target), false);
      assert.equal(existsSync(stop), false);
      assert.deepEqual(manifests(), []);
      assert.equal(existsSync(receipt), false);
    };
    const successorSource = `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
      import { finishBackup } from "./src/backend/app/bootstrap/startup-maintenance.ts";
      import { completePendingShutdownBackup } from "./src/backend/app/bootstrap/secure-env-bootstrap.ts";
      import { StorageMaintenanceCustodyUnavailableError } from "./src/backend/storage/maintenance/custody-availability.ts";
      const { port, workspace, person } = JSON.parse(process.argv[1]);
      await assert.rejects(RuntimeLifetimeLock.acquire(port), RuntimeAlreadyRunningError);
      process.send({ state: "blocked" });
      assert.equal((await once(process, "message"))[0], "finish");
      const lifetime = await RuntimeLifetimeLock.acquire(port);
      assert.equal(lifetime.port, port);
      const args = ["storage", "finish-shutdown-backup", workspace, person];
      const finish = () => finishBackup(workspace, args, () => lifetime, completePendingShutdownBackup);
      if (process.platform === "win32") {
        await assert.rejects(finish(), StorageMaintenanceCustodyUnavailableError);
        process.send({ state: "custody-refused" });
      } else {
        await finish();
        process.send({ state: "finished" });
        assert.equal((await once(process, "message"))[0], "late");
        await finishBackup(workspace, args, () => assert.fail("matching late finisher reached backup custody"), completePendingShutdownBackup);
        lifetime.assertHeld();
        process.send({ state: "late-finished" });
      }
      assert.equal((await once(process, "message"))[0], "close");
      await lifetime.close();
      process.exit(0);
    `;
    successor = launch(successorSource, JSON.stringify({ port: lifetime.port, workspace, person }));
    const successorClosed = once(successor.child, "close");
    closures.push(successorClosed);
    assert.deepEqual(await successor.next(), { state: "blocked" });
    await refused();
    const order = [first, first === "backend" ? "launcher" : "backend"];
    for (const [index, name] of order.entries()) {
      const peer = publishers.get(name);
      assert.ok(peer);
      assert.throws(() => lifetime.assertOwnedChildClosed(peer.child), /child-close-unproved/u);
      peer.child.send("close");
      assert.deepEqual(await peer.closed, [0, null]);
      lifetime.assertOwnedChildClosed(peer.child);
      if (index === 0) await refused();
    }
    upgradeStoppedShutdownMarkers(workspace, lifetime, true);
    await assertRuntimeLifetimeHeld(lifetime);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(oldStop), false);
    assert.equal(readFileSync(target, "utf8"), bytes);
    assert.equal(readFileSync(stop, "utf8"), "");
    const identity = statSync(target, { bigint: true });
    await finishBackup(workspace, args(latePerson), () => assert.fail("late finisher reached backup custody"), completePendingShutdownBackup);
    assert.equal(readFileSync(target, "utf8"), bytes);
    assert.equal(statSync(target, { bigint: true }).ino, identity.ino);
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(oldStop), false);
    const current = acquireEntrypointAdmission(workspace, "shared", lifetime);
    try {
      assert.deepEqual(readPendingShutdownBackup(workspace), new Set([person]));
      current.assertLive();
    } finally { current.release(); }
    assert.deepEqual(manifests(), []);
    assert.equal(existsSync(receipt), false);
    await lifetime.close();
    assert.throws(() => lifetime.assertHeld(), RuntimeLifetimeLockReleasedError);
    successor.child.send("finish");
    if (process.platform === "win32") {
      assert.deepEqual(await successor.next(), { state: "custody-refused" });
      assert.equal(readFileSync(target, "utf8"), bytes);
      assert.equal(statSync(target, { bigint: true }).ino, identity.ino);
      assert.deepEqual(manifests(), []);
      assert.equal(existsSync(receipt), false);
    } else {
      assert.deepEqual(await successor.next(), { state: "finished" });
      assert.equal(readPendingShutdownBackup(workspace), undefined);
      const [manifest] = manifests();
      assert.ok(manifest);
      assert.equal(manifests().length, 1);
      const manifestBytes = readFileSync(join(backupRoot, manifest));
      const receiptBytes = readFileSync(receipt);
      const receiptIdentity = statSync(receipt, { bigint: true });
      successor.child.send("late");
      assert.deepEqual(await successor.next(), { state: "late-finished" });
      assert.equal(readPendingShutdownBackup(workspace), undefined);
      assert.deepEqual(manifests(), [manifest]);
      assert.equal(readFileSync(join(backupRoot, manifest)).equals(manifestBytes), true);
      assert.equal(readFileSync(receipt).equals(receiptBytes), true);
      assert.equal(statSync(receipt, { bigint: true }).ino, receiptIdentity.ino);
    }
    await assert.rejects(async () => {
      const competing = await RuntimeLifetimeLock.acquire(lifetime.port);
      try { assert.fail("successor must retain the same kernel listener"); }
      finally { await competing.close(); }
    }, RuntimeAlreadyRunningError);
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(oldStop), false);
    successor.child.send("close");
    assert.deepEqual(await successorClosed, [0, null]);
    successorLifetime = await RuntimeLifetimeLock.acquire(lifetime.port);
    await assertRuntimeLifetimeHeld(successorLifetime);
    if (process.platform !== "win32") {
      await withStoppedMachineStorage(workspace, successorLifetime, async (machine, owned) => {
        const admission = machine.profiles.admitStoppedProfileRepair(person, machine.machine.maintenanceOperation());
        owned.push(admission);
        const [manifest] = manifests();
        assert.ok(manifest);
        const verified = verifyStoppedBackupManifestAtPath(admission, join(backupRoot, manifest));
        assert.equal(verified.manifest.profileId, person);
      });
    }
  } finally {
    lifetime.terminateOwnedChildren();
    if (successor?.child.exitCode === null && successor.child.signalCode === null) successor.child.kill("SIGKILL");
    await Promise.all(closures);
    await successorLifetime?.close();
    await lifetime.close();
    await world.close();
  }
});

it("settles converted matching-person debt through real backups and recovers only the eligible people", async () => {
  const world = await createProfileSessionWorld("exclusive");
  onTestFinished(world.close);
  const context = world.machine.readInstallationContext();
  assert.ok(context);
  const { workspace } = context;
  const originalLifetime = world.machine.lifetime;
  assert.ok(originalLifetime instanceof RuntimeLifetimeLock);
  let lifetime = originalLifetime;
  const ids = new Map<string, string>();
  const at = "2026-10-15T20:00:00.000Z";
  for (const role of ["eligible", "wiped", "held"]) {
    const session = world.open();
    const person = await world.signUp(session, {
      ...BOUND_FIXTURE_SIGN_IN, email: `${role}@ucsd.edu`, firstName: "Fixture", lastName: "Example", createdAt: at,
    });
    ids.set(role, person.profileId);
    if (role === "eligible") {
      const result = await world.logOut(session, person.token, at);
      assert.equal(result.state, "signed-out");
      const registry = world.machine.readProfileRegistry();
      assert.equal(registry.activeProfileId, null);
      assert.deepEqual(registry.profiles.map(row => [row.profileId, row.credentialState]), [[person.profileId, "saved"]]);
    }
    await session.close();
    if (role === "wiped") createProfileRegistry(world.machine).advanceSession(null);
  }
  const personId = (role: string) => {
    const id = ids.get(role);
    assert.ok(id);
    return id;
  };
  const eligible = personId("eligible");
  const held = personId("held");
  const wiped = personId("wiped");
  const unregistered = "00000000-0000-4000-8000-000000000001";
  const registered = world.machine.readProfileRegistry();
  persistRegistry(world.machine, {
    ...registered,
    profiles: registered.profiles.map(row => row.profileId === wiped ? { ...row, credentialState: "wiped" } : row),
  });
  assert.deepEqual(world.machine.readProfileRegistry().profiles.map(row => [row.profileId, row.credentialState]), [
    [eligible, "saved"], [wiped, "wiped"], [held, "saved"],
  ]);
  const root = (id: string) => join(world.machineRoot, "profiles", id);
  const receipt = (id: string) => join(root(id), ".startup-inspection.json");
  const backups = (id: string) => {
    const directory = join(root(id), "backups", "authority");
    return existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).sort() : [];
  };
  assert.equal(world.machine.readProfileRegistry().activeProfileId, held);
  const owner = world.machine.profiles.admitProfile(held);
  try {
    registerBoundProfile(owner, world.machine);
    try {
      using database = AuthorityDatabase.open(owner, { path: join(root(held), "state.db"), busyTimeoutMs: 250, migrationOwner: "converted-debt" },
        { credentials: boundProfileCredentials(owner) });
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      database.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
    } finally {
      unregisterBoundProfile(owner);
    }
  } finally {
    owner.release();
  }
  createProfileRegistry(world.machine).advanceSession(null);
  world.machine.release();
  const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
  const target = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
  const debt = [eligible, held, wiped, unregistered];
  const bytes = JSON.stringify({ people: debt }) + "\n";
  const finish = (...people: string[]) => finishBackup(workspace, ["storage", "finish-shutdown-backup", workspace, ...people],
    () => lifetime, completePendingShutdownBackup);
  writeFileSync(source, bytes, { mode: 0o600 });
  await assert.rejects(finish(...debt), /stopped-upgrade-required/u);
  assert.equal(readFileSync(source, "utf8"), bytes);
  assert.equal(existsSync(target), false);
  await assertRuntimeLifetimeHeld(lifetime);
  upgradeStoppedShutdownMarkers(workspace, lifetime, true);
  await assertRuntimeLifetimeHeld(lifetime);
  assert.equal(existsSync(source), false);
  assert.equal(readFileSync(target, "utf8"), bytes);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set(debt));
  if (process.platform === "win32") {
    for (const id of debt) {
      assert.deepEqual(backups(id), []);
      rmSync(receipt(id), { force: true });
    }
    await assert.rejects(finish(...debt), StorageMaintenanceCustodyUnavailableError);
    assert.equal(readFileSync(target, "utf8"), bytes);
    for (const id of debt) {
      assert.deepEqual(backups(id), []);
      assert.equal(existsSync(receipt(id)), false);
    }
    await assertRuntimeLifetimeHeld(lifetime);
    return;
  }
  assert.equal(isStartupProfileHeld(lifetime, wiped), false);
  rmSync(receipt(wiped), { force: true });
  await finish(wiped);
  assert.equal(readFileSync(target, "utf8"), bytes);
  assert.deepEqual(backups(wiped), []);
  assert.equal(existsSync(receipt(wiped)), false);
  const alterHeldRun = (statement: string) => {
    const raw = new DatabaseSync(join(root(held), "state.db"));
    try { raw.exec(statement); } finally { raw.close(); }
  };
  const heldEnvelope = () => {
    const raw = new DatabaseSync(join(root(held), "state.db"), { readOnly: true });
    try { return raw.prepare("SELECT envelope_json FROM runs").get()?.envelope_json; } finally { raw.close(); }
  };
  alterHeldRun("UPDATE runs SET envelope_json=json_set(envelope_json,'$.unrecognizedFixtureField',1)");
  const damagedEnvelope = heldEnvelope();
  assert.equal(typeof damagedEnvelope, "string");
  await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null });
  assert.equal(isStartupProfileHeld(lifetime, eligible), false);
  assert.equal(isStartupProfileHeld(lifetime, held), true);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set(debt));
  assert.equal(heldEnvelope(), damagedEnvelope);
  for (const id of debt) {
    assert.deepEqual(backups(id), []);
    rmSync(receipt(id), { force: true });
  }
  await finish(...debt);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set([held, wiped]));
  assert.equal(backups(eligible).length, 1);
  assert.equal(existsSync(receipt(eligible)), true);
  for (const id of [held, wiped, unregistered]) {
    assert.deepEqual(backups(id), []);
    assert.equal(existsSync(receipt(id)), false);
  }
  const verifyBackup = (id: string) => withStoppedMachineStorage(workspace, lifetime, async (machine, owned) => {
    const admission = machine.profiles.admitStoppedProfileRepair(id, machine.machine.maintenanceOperation());
    owned.push(admission);
    const [manifest] = backups(id);
    assert.ok(manifest);
    const verified = verifyStoppedBackupManifestAtPath(admission, join(root(id), "backups", "authority", manifest));
    assert.equal(verified.manifest.profileId, id);
  });
  await verifyBackup(eligible);
  const retained = readFileSync(target, "utf8");
  await finish(held);
  assert.equal(readFileSync(target, "utf8"), retained);
  assert.deepEqual(backups(held), []);
  assert.equal(heldEnvelope(), damagedEnvelope);
  await assertRuntimeLifetimeHeld(lifetime);
  addPendingShutdownBackup(workspace, [eligible]);
  await finish(eligible);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set([held, wiped]));
  assert.equal(backups(eligible).length, 2);
  assert.deepEqual(backups(held), []);
  assert.equal(existsSync(receipt(held)), false);
  assert.equal(existsSync(receipt(wiped)), false);
  alterHeldRun("UPDATE runs SET envelope_json=json_remove(envelope_json,'$.unrecognizedFixtureField')");
  await lifetime.close();
  lifetime = await runtimeLifetimeLock();
  await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null });
  assert.equal(isStartupProfileHeld(lifetime, held), false);
  rmSync(receipt(held), { force: true });
  rmSync(receipt(wiped), { force: true });
  const eligibleBackups = backups(eligible);
  const eligibleReceipt = readFileSync(receipt(eligible));
  await finish(held);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set([wiped]));
  assert.equal(backups(held).length, 1);
  assert.equal(existsSync(receipt(held)), true);
  await verifyBackup(held);
  assert.deepEqual(backups(eligible), eligibleBackups);
  assert.equal(readFileSync(receipt(eligible)).equals(eligibleReceipt), true);
  addPendingShutdownBackup(workspace, [eligible]);
  await finish(unregistered);
  assert.deepEqual(readPendingShutdownBackup(workspace), new Set([wiped, eligible]));
  assert.deepEqual(backups(eligible), eligibleBackups);
  assert.equal(backups(held).length, 1);
  assert.deepEqual(backups(wiped), []);
  assert.equal(existsSync(receipt(wiped)), false);
  assert.equal(existsSync(source), false);
  await assertRuntimeLifetimeHeld(lifetime);
});
