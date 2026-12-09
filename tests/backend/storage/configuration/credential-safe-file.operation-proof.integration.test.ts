import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { it } from "vitest";
import { withOperationProof, withPrivateFileLock } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { createBoundProfileFixture, withOfflineMaintenance } from "../../../support/helpers/admission-fixture.js";

it("refuses a private lock swapped while held inside one operation proof that spans awaits", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-shared-proof-lock-")));
  try {
    await withOperationProof(async () => {
      await nextTurn();
      assert.throws(() => withPrivateFileLock(directory, ".shared.lock", held => {
        const path = join(directory, ".shared.lock"), bytes = readFileSync(path);
        writeFileSync(join(directory, ".swap"), bytes, { mode: 0o600 });
        renameSync(join(directory, ".swap"), path);
        assert.throws(() => held.assertHeld(), /private lock changed/u);
      }), /private lock changed/u);
      await nextTurn();
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("refuses a stopped profile check after the profile registry changes inside one operation proof that spans awaits", async () => {
  const fixture = await createBoundProfileFixture();
  const profileId = fixture.admission.profileBinding.profileId;
  const registry = join(fixture.machine.stateRoot, "machine", "profiles.json"), original = readFileSync(registry);
  try {
    await withOfflineMaintenance(fixture.machine, async operation => {
      const repair = fixture.machine.profiles.admitStoppedProfileRepair(profileId, operation);
      try {
        await withOperationProof(async () => {
          repair.assertLive();
          await nextTurn();
          repair.assertLive();
          const document: { profiles: { profileId: string; createdAt: string }[] } = JSON.parse(original.toString("utf8"));
          const row = document.profiles.find(entry => entry.profileId === profileId);
          assert.ok(row);
          row.createdAt = "2026-01-01T00:00:00.000Z";
          writeFileSync(join(fixture.machine.stateRoot, "machine", ".profiles.swap"), JSON.stringify(document), { mode: 0o600 });
          renameSync(join(fixture.machine.stateRoot, "machine", ".profiles.swap"), registry);
          await nextTurn();
          assert.throws(() => repair.assertLive(), /profile-storage-claim-changed|profile-registry-observation-changed/u);
        });
      } finally {
        writeFileSync(registry, original, { mode: 0o600 });
        repair.release();
      }
    });
  } finally { await fixture.close(); }
});
