import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { noteWorkspaceStop } from "../../../../../src/backend/app/bootstrap/workspace-stop.js";
import { noteShutdownBackup } from "../../../../../src/backend/app/composition/shutdown-backup.js";
import { maintenanceCustodyAvailable } from "../../../../../src/backend/storage/maintenance/custody-availability.js";
import { revalidateOperationProof, withOperationProof } from "../../../../../src/backend/storage/configuration/credential-safe-file.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

function evidencePaths(f: Fixture) {
  const control = join(f.workspace, ".tracker", "control");
  return { profiles: join(f.machine.stateRoot, "machine", "profiles.json"), locator: join(control, "locator.json"), installation: join(control, "installation.json") };
}

function countOpens(paths: readonly string[]): { count: () => number } {
  const open = fs.openSync;
  let opened = 0;
  vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (typeof target === "string" && paths.includes(target)) opened++;
    return open(target, flags, mode);
  });
  syncBuiltinESMExports();
  return { count: () => opened };
}

afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

it("reuses a registry proved by an earlier operation without reopening its evidence or locator", async () => {
  const f = await createBoundProfileFixture();
  try {
    const { profiles, locator, installation } = evidencePaths(f);
    const proved = f.machine.readProfileRegistry();
    const opens = countOpens([profiles, locator, installation]);
    const reused = f.machine.readProfileRegistry();
    assert.equal(opens.count(), 0);
    assert.equal(reused, proved);
    assert.equal(Object.isFrozen(reused), true);
    assert.equal(reused.activeProfileId, f.admission.profileBinding.profileId);
  } finally { await f.close(); }
});

it.each(["profiles", "locator", "installation"] as const)("proves the registry again from files after %s evidence changes between operations", async name => {
  const f = await createBoundProfileFixture();
  try {
    const paths = evidencePaths(f);
    const proved = f.machine.readProfileRegistry();
    fs.utimesSync(paths[name], new Date(), new Date());
    const opens = countOpens([paths.profiles, paths.locator]);
    const current = f.machine.readProfileRegistry();
    assert.ok(opens.count() >= 2);
    assert.notEqual(current, proved);
    assert.deepEqual(current, proved);
  } finally { await f.close(); }
});

it("refuses a registry replaced between operations instead of returning the kept proof", async () => {
  const f = await createBoundProfileFixture();
  const { profiles } = evidencePaths(f), original = fs.readFileSync(profiles);
  try {
    f.machine.readProfileRegistry();
    fs.writeFileSync(profiles, "{}");
    assert.throws(() => f.machine.readProfileRegistry());
  } finally { fs.writeFileSync(profiles, original); await f.close(); }
});

it("refuses a pending profile publication that appears after the registry was kept", async () => {
  const f = await createBoundProfileFixture();
  const publication = join(f.workspace, ".tracker", "control", "profile-publication.json");
  try {
    f.machine.readProfileRegistry();
    fs.writeFileSync(publication, "{}", { mode: 0o600 });
    assert.throws(() => f.machine.readProfileRegistry());
  } finally { fs.rmSync(publication, { force: true }); await f.close(); }
});

it("serves no dashboard read from a kept dashboard proof once a profile publication is pending", async () => {
  const f = await createBoundProfileFixture();
  const publication = join(f.workspace, ".tracker", "control", "profile-publication.json");
  try {
    const check = () => f.machine.readProfileRegistry().activeProfileId;
    assert.equal(await f.machine.machine.withDashboardRegistryProof(check), f.admission.profileBinding.profileId);
    fs.writeFileSync(publication, "{}", { mode: 0o600 });
    let ran = false;
    await assert.rejects(f.machine.machine.withDashboardRegistryProof(() => { ran = true; return check(); }));
    assert.equal(ran, true);
  } finally { fs.rmSync(publication, { force: true }); await f.close(); }
});

it("keeps a registry proof during stopped-store staging and rejects unrelated machine entries", async () => {
  const f = await createBoundProfileFixture();
  const stage = join(f.machine.stateRoot, "machine", `.stopped-store.${randomUUID()}.tmp`);
  try {
    withOperationProof(() => {
      f.machine.readProfileRegistry();
      fs.writeFileSync(stage, "", { mode: 0o600, flag: "wx" });
      revalidateOperationProof();
      fs.renameSync(stage, stage + ".unexpected");
      assert.throws(() => revalidateOperationProof(), /profile-registry-observation-changed/u);
    });
  } finally {
    fs.rmSync(stage, { force: true });
    fs.rmSync(stage + ".unexpected", { force: true });
    await f.close();
  }
});

it("keeps a held registry admission valid when shutdown publishes both markers", async () => {
  const f = await createBoundProfileFixture();
  const control = join(f.workspace, ".tracker", "control");
  const names = ["stop-incomplete", "shutdown-backup.pending.json", "shutdown-backup.pending.json.stage"] as const;
  const paths = (parent: string) => names.map(name => fs.existsSync(join(parent, name)));
  const root = f.machine.stateRoot;
  try {
    withOperationProof(() => {
      assert.equal(f.machine.readProfileRegistry().activeProfileId, f.admission.profileBinding.profileId);
      assert.deepEqual(paths(control), [false, false, false]);
      assert.deepEqual(paths(root), [false, false, false]);
      const fail = (notice: string): never => { throw new Error(notice); };
      noteWorkspaceStop(f.workspace, fail);
      noteShutdownBackup(f.workspace, f.machine, f.lifetime);
      revalidateOperationProof();
      assert.deepEqual(paths(root), [false, false, false]);
      assert.deepEqual(paths(control), [true, maintenanceCustodyAvailable(), false]);
      if (maintenanceCustodyAvailable()) assert.deepEqual(
        JSON.parse(fs.readFileSync(join(control, names[1]), "utf8")),
        { people: [f.admission.profileBinding.profileId], stopping: true },
      );
    });
  } finally { await f.close(); }
});
