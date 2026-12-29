import assert from "node:assert/strict";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { addPendingShutdownBackup, hasPendingShutdownBackup, readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { noteWorkspaceStop, reportWorkspaceStop } from "../../../../src/backend/app/bootstrap/workspace-stop.js";
import { finishBackup, upgradeStoppedShutdownMarkers } from "../../../../src/backend/app/bootstrap/startup-maintenance.js";
import { completePendingShutdownBackup } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { assertRuntimeLifetimeHeld } from "../../../support/helpers/backend/runtime-lifetime.js";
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
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";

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
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-publisher-order-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const children: ChildProcess[] = [];
  const closures: Promise<unknown[]>[] = [];
  const { launch } = createAdmissionChildFixtures(children);
  const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
  const oldStop = join(workspace, ".tracker", "data", "stop-incomplete");
  const target = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
  const stop = join(workspace, ".tracker", "control", "stop-incomplete");
  const person = "00000000-0000-4000-8000-000000000001";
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
  try {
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
    };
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
  } finally {
    lifetime.terminateOwnedChildren();
    await Promise.all(closures);
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("settles converted matching-person debt through real backups and recovers only the eligible people", async () => {
  const world = await createProfileSessionWorld("exclusive");
  const context = world.machine.readInstallationContext();
  assert.ok(context);
  const { workspace } = context;
  const originalLifetime = world.machine.lifetime;
  assert.ok(originalLifetime instanceof RuntimeLifetimeLock);
  let lifetime = originalLifetime;
  const ids = new Map<string, string>();
  const at = "2026-10-15T20:00:00.000Z";
  try {
    for (const role of ["signed-out", "eligible", "held"]) {
      const session = world.open();
      const person = await world.signUp(session, {
        ...BOUND_FIXTURE_SIGN_IN, email: `${role}@ucsd.edu`, firstName: "Fixture", lastName: "Example", createdAt: at,
      });
      ids.set(role, person.profileId);
      if (role === "signed-out") {
        const result = await world.logOut(session, person.token, at);
        assert.equal(result.state, "signed-out");
      }
      await session.close();
      createProfileRegistry(world.machine).advanceSession(null);
    }
    const personId = (role: string) => {
      const id = ids.get(role);
      assert.ok(id);
      return id;
    };
    const eligible = personId("eligible");
    const held = personId("held");
    const signedOut = personId("signed-out");
    const unregistered = "00000000-0000-4000-8000-000000000001";
    assert.deepEqual(world.machine.readProfileRegistry().profiles.map(row => [row.profileId, row.credentialState]), [
      [signedOut, "wiped"], [eligible, "saved"], [held, "saved"],
    ]);
    const root = (id: string) => join(world.machineRoot, "profiles", id);
    const receipt = (id: string) => join(root(id), ".startup-inspection.json");
    const backups = (id: string) => {
      const directory = join(root(id), "backups", "authority");
      return existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).sort() : [];
    };
    const owner = world.machine.profiles.admitProfile(held);
    registerBoundProfile(owner, world.machine);
    try {
      const database = AuthorityDatabase.open(owner, { path: join(root(held), "state.db"), busyTimeoutMs: 250, migrationOwner: "converted-debt" },
        { credentials: boundProfileCredentials(owner) });
      try {
        database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
        database.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
      } finally { database.close(); }
    } finally {
      unregisterBoundProfile(owner);
      owner.release();
    }
    world.machine.release();
    const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
    const target = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
    const debt = [eligible, held, signedOut, unregistered];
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
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([held, signedOut]));
    assert.equal(backups(eligible).length, 1);
    assert.equal(existsSync(receipt(eligible)), true);
    for (const id of [held, signedOut, unregistered]) {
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
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([held, signedOut]));
    assert.equal(backups(eligible).length, 2);
    assert.deepEqual(backups(held), []);
    assert.equal(existsSync(receipt(held)), false);
    alterHeldRun("UPDATE runs SET envelope_json=json_remove(envelope_json,'$.unrecognizedFixtureField')");
    await lifetime.close();
    lifetime = await RuntimeLifetimeLock.acquire(0);
    await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null });
    assert.equal(isStartupProfileHeld(lifetime, held), false);
    rmSync(receipt(held), { force: true });
    const eligibleBackups = backups(eligible);
    const eligibleReceipt = readFileSync(receipt(eligible));
    await finish(held);
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([signedOut]));
    assert.equal(backups(held).length, 1);
    assert.equal(existsSync(receipt(held)), true);
    await verifyBackup(held);
    assert.deepEqual(backups(eligible), eligibleBackups);
    assert.equal(readFileSync(receipt(eligible)).equals(eligibleReceipt), true);
    addPendingShutdownBackup(workspace, [eligible]);
    await finish(unregistered);
    assert.deepEqual(readPendingShutdownBackup(workspace), new Set([signedOut, eligible]));
    assert.deepEqual(backups(eligible), eligibleBackups);
    assert.equal(backups(held).length, 1);
    assert.deepEqual(backups(signedOut), []);
    assert.equal(existsSync(receipt(signedOut)), false);
    assert.equal(existsSync(source), false);
    await assertRuntimeLifetimeHeld(lifetime);
  } finally {
    await lifetime.close();
    await world.close();
  }
});
