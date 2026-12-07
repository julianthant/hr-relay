import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { rebaseCloneSettings } from "../../../scripts/verify/disposable-clone-settings.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../../../scripts/verify/prelogin-rehearsal.js";
import { assertProfileBrowserRoot } from "../../../src/backend/app/composition/profile-credential-inventory.js";
import { upgradeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../src/backend/runs/commands/settings-service.js";
import { activeSettingsConfig, readBootSettings } from "../../../src/backend/runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SettingsPatchSchema } from "../../../src/models/config/settings.js";
import { systemIdFactory } from "../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";

const host = hostConfigFacts({});

function openSettings(person: RuntimeAdmission) {
  const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
  const authority = AuthorityDatabase.open(person, { path: join(person.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "clone-settings-test" },
    systemClock, undefined, undefined, undefined, credentials);
  const resolve = (settings: unknown) => resolveConfigWithProvenance(settings, host, systemClock,
    { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot });
  return { authority, credentials, resolve };
}

function saveOutsideDownloads(person: RuntimeAdmission, downloadsDir: string): void {
  const { authority, credentials, resolve } = openSettings(person);
  try {
    const saved = authority.withAuthorityTransaction(repositories => {
      const current = readBootSettings(repositories);
      if (repositories.runtimeConfig.get() === undefined) {
        const { config, fingerprint, provenance, preferences, preferencesFingerprint } = resolve(current.settings);
        repositories.runtimeConfig.initialize({ configSnapshotId: randomUUID(), revision: current.revision, config, fingerprint, provenance,
          preferences, preferencesFingerprint, capturedAt: systemClock.now().toISOString(), capturedBy: LOCAL_OPERATOR_ACTOR_ID });
      }
      return current;
    });
    const patch = SettingsPatchSchema.parse({ "paths.downloadsDir": { set: downloadsDir } });
    const applied = executeSettingsCommand({ authority, settings: createSettingsApplicationExecutor(resolve, credentials), clock: systemClock, ids: systemIdFactory }, {
      commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
      payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
    });
    assert.equal(applied.state, "applied");
  } finally { authority.close(); }
}

function activeState(person: RuntimeAdmission) {
  const { authority } = openSettings(person);
  try {
    return authority.withAuthorityReadSnapshot(() => ({ paths: activeSettingsConfig(authority.authority).paths,
      saved: readBootSettings(authority.authority).settings }));
  } finally { authority.close(); }
}

it("makes a clone that carries an outside browser root and output path ready for sign-in", async () => {
  const source = await createBoundProfileFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-clone-settings-")));
  try {
    const profileId = source.admission.profileBinding.profileId;
    const outside = join(root, "downloads");
    mkdirSync(outside, { mode: 0o700 });
    saveOutsideDownloads(source.admission, outside);
    const sourceBrowserRoot = activeState(source.admission).paths.browserProfileRoot;
    await source.closeController();
    const clone = join(root, "clone");
    mkdirSync(clone, { mode: 0o700 });
    copyDisposableProfile(source.workspace, clone, "tracker");
    rebindControlWorkspace(clone, clone);
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    let machine: RuntimeAdmission | undefined, person: RuntimeAdmission | undefined;
    try {
      await upgradeRegisteredPersonStores(clone, lifetime, host);
      machine = acquireEntrypointAdmission(clone, "exclusive", lifetime);
      person = machine.profiles.admitProfile(profileId);
      const copied = activeState(person).paths.browserProfileRoot;
      assert.equal(copied, sourceBrowserRoot);
      const admitted = person;
      assert.throws(() => assertProfileBrowserRoot(admitted, copied), { code: "PROFILE_BROWSER_ROOT_REFUSED" });

      assert.deepEqual(rebaseCloneSettings({ person, workspace: clone, host, owner: "clone-settings-test" }), ["downloadsDir"]);

      const rebased = activeState(person);
      assert.equal(rebased.paths.browserProfileRoot, join(person.stateRoot, "browsers"));
      assertProfileBrowserRoot(person, rebased.paths.browserProfileRoot);
      assert.ok(rebased.paths.downloadsDir.startsWith(clone));
      assert.equal(rebased.saved.paths?.downloadsDir, undefined);
    } finally { person?.release(); machine?.release(); await lifetime.close(); }
  } finally { await source.close(); rmSync(root, { recursive: true, force: true }); }
});
