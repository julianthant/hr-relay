import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { createBrowserRoots, workerProfileDirectory } from "../../../../src/backend/storage/browser-roots.js";
import { assertSetupRootDraft } from "../../../../src/backend/storage/maintenance/profile-browser-inventory.js";
import { enumerateProfileCredentialMembership } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const profileId = randomUUID(), operationId = randomUUID(), accountId = randomUUID();
const root = { profileId, owner: { operationId, accountId, providerGeneration: 1 } };
const reenrol = { schemaVersion: 1, kind: "duo-reenrol", operationId, profileId, createdAt: "2026-11-13T12:00:00.000Z",
  draft: { accountId, generation: 1, attempts: [] } };
const signUp = { schemaVersion: 2, kind: "sign-up", operationId, profileId, commandId: randomUUID(), writeId: randomUUID(),
  firstName: "Synthetic", lastName: "Operator", createdAt: "2026-11-13T12:00:00.000Z", commandFingerprint: "b".repeat(64), phase: "applying",
  credentials: { operationId: randomUUID(), keyId: randomUUID(), generation: 1, phase: "ready" }, onboarding: { accountId, generation: 1, attempts: [] } };

it("binds a stopped setup root to its sign-up or Duo re-enrolment draft", () => {
  assert.doesNotThrow(() => assertSetupRootDraft(signUp, root));
  assert.doesNotThrow(() => assertSetupRootDraft(reenrol, root));
});

it("refuses a setup root whose draft names another profile, account or generation, or that no draft owns", () => {
  for (const changed of [{ ...reenrol, profileId: randomUUID() }, { ...reenrol, draft: { ...reenrol.draft, accountId: randomUUID() } },
    { ...reenrol, draft: { ...reenrol.draft, generation: 2 } }, { ...reenrol, operationId: randomUUID() }]) {
    assert.throws(() => assertSetupRootDraft(changed, root), /profile-inventory-browser-membership-unavailable/u);
  }
  assert.throws(() => assertSetupRootDraft({ ...signUp, onboarding: undefined }, root), /profile-inventory-browser-membership-unavailable/u);
  assert.throws(() => assertSetupRootDraft({ schemaVersion: 3, kind: "logout", operationId, profileId, sessionGeneration: 1,
    source: { database: { device: 1, inode: 1 } }, at: "2026-11-13T12:00:00.000Z", phase: "admitted" }, root), /profile-inventory-browser-membership-unavailable/u);
});

it("inventories files inside retained workflow host profiles and refuses an unowned browser directory", async () => {
  const fixture = await createBoundProfileFixture();
  const { admission, stateRoot } = fixture;
  const profileRoot = join(stateRoot, "browsers");
  const shared = join(profileRoot, "workflow-host");
  const overflow = join(profileRoot, "workflow-host-ucpath");
  const custody = { slots: [], configSnapshots: [], artifactReferences: [], upgrades: [] };
  const layout = { workerDirectory: workerProfileDirectory };
  const enumerate = () => enumerateProfileCredentialMembership(admission, custody, profileRoot, layout);
  try {
    const roots = createBrowserRoots(admission);
    for (const profileDirectory of [shared, overflow]) {
      const launch = roots.beginLaunch({ profileId: admission.profileBinding.profileId, profileRoot,
        profileDirectory, credentialFingerprint: null, owner: { kind: "workflow-host" } });
      mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
      launch.opened();
      launch.closing();
      launch.closed();
    }
    const sharedLocalState = join(shared, "Local State");
    writeFileSync(sharedLocalState, "{}", { mode: 0o600 });
    const overflowDefault = join(overflow, "Default");
    const overflowLoginData = join(overflowDefault, "Login Data");
    mkdirSync(overflowDefault, { mode: 0o700 });
    writeFileSync(overflowLoginData, "", { mode: 0o600 });
    const inventory = enumerate();
    assert.ok(inventory.copies.includes(sharedLocalState));
    assert.ok(inventory.copies.includes(overflowLoginData));
    assert.deepEqual(inventory.loginDataPaths, [overflowLoginData]);
    mkdirSync(join(profileRoot, "workflow-host-foreign"), { mode: 0o700 });
    assert.throws(enumerate, /profile-inventory-browser-membership-unavailable/u);
  } finally { await fixture.close(); }
});

it("tracks the private startup receipt and stage while refusing a stray neighboring file", async () => {
  const f = await createBoundProfileFixture();
  const receipt = join(f.stateRoot, ".startup-inspection.json"), stage = join(f.stateRoot, `.startup-inspection-${randomUUID()}.tmp`);
  const custody = { slots: [], configSnapshots: [], artifactReferences: [], upgrades: [] };
  const enumerate = () => enumerateProfileCredentialMembership(f.admission, custody, join(f.stateRoot, "browsers"), { workerDirectory: workerProfileDirectory });
  try {
    for (const path of [receipt, stage]) writeFileSync(path, "{}", { mode: 0o600 });
    const inventory = enumerate();
    for (const path of [receipt, stage]) {
      assert.ok(inventory.identities.some(entry => entry.path === path));
      assert.equal(inventory.copies.includes(path), false);
      assert.equal(inventory.backupPaths.includes(path), false);
    }
    writeFileSync(`${receipt}.stray`, "{}", { mode: 0o600 });
    assert.throws(enumerate, /profile-inventory-unowned-entry/u);
  } finally { await f.close(); }
});
