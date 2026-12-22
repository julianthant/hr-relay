import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, onTestFinished } from "vitest";
import { assertRetainedControlUpgradeExcludesProfile } from "../../../../src/backend/storage/admission/release-control.js";
import { archiveBytes, completedControlUpgradeGroup } from "../../../support/fixtures/storage/completed-control-upgrade-archive.js";

it("checks validated historical registry membership without changing the archive", () => {
  const control = realpathSync(mkdtempSync(join(tmpdir(), "erase-archive-")));
  onTestFinished(() => rmSync(control, { recursive: true, force: true }));
  const directory = join(control, "profile-control-upgrades"), installationId = randomUUID(), profileId = randomUUID();
  mkdirSync(directory, { mode: 0o700 });
  const { prefix } = completedControlUpgradeGroup(directory, installationId, 5, { registryProfileId: profileId });
  const before = archiveBytes(directory), unrelated = randomUUID();
  assert.ok(Object.keys(before).every(name => !name.includes(profileId)));
  assertRetainedControlUpgradeExcludesProfile(control, installationId, unrelated);
  assert.throws(() => assertRetainedControlUpgradeExcludesProfile(control, installationId, profileId),
    /account-deletion-retained-installation-backup/u);
  assert.deepEqual(archiveBytes(directory), before);

  writeFileSync(`${prefix}.registry.before.json`, "{}");
  const incomplete = archiveBytes(directory);
  assert.throws(() => assertRetainedControlUpgradeExcludesProfile(control, installationId, unrelated),
    /profile-control-upgrade-archive-invalid/u);
  assert.deepEqual(archiveBytes(directory), incomplete);
});
