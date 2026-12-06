import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { createBrowserRoots, workerProfileDirectory } from "../../../../src/backend/storage/browser-roots.js";
import * as profileCustody from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { assertSetupRootDraft, enumerateProfileCredentialMembership } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const profileId = randomUUID(), operationId = randomUUID(), accountId = randomUUID();
const root = { profileId, owner: { operationId, accountId, providerGeneration: 1 } };
const reenrol = { schemaVersion: 1, kind: "duo-reenrol", operationId, profileId, createdAt: "2026-11-13T12:00:00.000Z",
  draft: { accountId, generation: 1, attempts: [] } };
const signUp = { schemaVersion: 2, kind: "sign-up", operationId, profileId, commandId: randomUUID(), writeId: randomUUID(), emailKey: "a".repeat(64),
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
    const launch = createBrowserRoots(admission).beginLaunch({ profileId: admission.profileBinding.profileId, profileRoot,
      profileDirectory: shared, credentialFingerprint: null, owner: { kind: "workflow-host" } });
    const sharedLocalState = join(shared, "Local State");
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    writeFileSync(sharedLocalState, "{}", { mode: 0o600 });
    launch.opened();
    launch.closing();
    launch.closed();
    assert.ok(enumerate().copies.includes(sharedLocalState));

    const overflowDefault = join(overflow, "Default");
    const overflowLoginData = join(overflowDefault, "Login Data");
    mkdirSync(overflowDefault, { recursive: true, mode: 0o700 });
    writeFileSync(overflowLoginData, "", { mode: 0o600 });
    const retained = profileCustody.retainedBrowserProfiles;
    const registry = vi.spyOn(profileCustody, "retainedBrowserProfiles").mockImplementation((...args) =>
      [...retained(...args), { profileRoot, profileDirectory: overflow, cleanupCompleted: true }]);
    try {
      const inventory = enumerate();
      assert.ok(inventory.copies.includes(overflowLoginData));
      assert.deepEqual(inventory.loginDataPaths, [overflowLoginData]);
      mkdirSync(join(profileRoot, "workflow-host-foreign"), { mode: 0o700 });
      assert.throws(enumerate, /profile-inventory-browser-membership-unavailable/u);
    } finally { registry.mockRestore(); }
  } finally { await fixture.close(); }
});
