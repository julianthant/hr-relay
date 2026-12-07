import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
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
const refusal = vi.hoisted(() => ({ next: false }));

vi.mock("../../../src/backend/runs/commands/settings-service.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/backend/runs/commands/settings-service.js")>();
  return { createSettingsApplicationExecutor: (...input: Parameters<typeof actual.createSettingsApplicationExecutor>) => {
    const executor = actual.createSettingsApplicationExecutor(...input);
    return { ...executor, applyOrdinary: (...command: Parameters<typeof executor.applyOrdinary>) => refusal.next
      ? { state: "rejected" as const, code: "not-editable" as const, message: "refused by the test" }
      : executor.applyOrdinary(...command) };
  } };
});

function openSettings(person: RuntimeAdmission) {
  const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
  const authority = AuthorityDatabase.open(person, { path: join(person.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "clone-settings-test" },
    systemClock, undefined, undefined, undefined, credentials);
  const resolve = (settings: unknown) => resolveConfigWithProvenance(settings, host, systemClock,
    { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot });
  return { authority, credentials, resolve };
}

function saveSettings(person: RuntimeAdmission, paths: Readonly<Record<string, string>>): void {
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
    if (Object.keys(paths).length === 0) return;
    const patch = SettingsPatchSchema.parse(Object.fromEntries(Object.entries(paths).map(([key, set]) => [`paths.${key}`, { set }])));
    const applied = executeSettingsCommand({ authority, settings: createSettingsApplicationExecutor(resolve, credentials), clock: systemClock, ids: systemIdFactory }, {
      commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
      payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
    });
    assert.equal(applied.state, "applied");
  } finally { authority.close(); }
}

function holdForShutdown(person: RuntimeAdmission): void {
  const { authority } = openSettings(person);
  try {
    authority.withAuthorityTransaction(repositories => {
      const active = repositories.runtimeConfig.get();
      assert.ok(active);
      repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: active.generation, reason: "shutdown" });
    });
  } finally { authority.close(); }
}

function activeState(person: RuntimeAdmission) {
  const { authority } = openSettings(person);
  try {
    return authority.withAuthorityReadSnapshot(() => {
      const saved = readBootSettings(authority.authority);
      return { paths: activeSettingsConfig(authority.authority).paths, saved: saved.settings, revision: saved.revision,
        active: authority.authority.runtimeConfig.get(), admission: authority.authority.runs.admission() };
    });
  } finally { authority.close(); }
}

function extensionDirectory(path: string): string {
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "workflow-manifest.json"), JSON.stringify({ manifest_version: 3, name: "clone-settings-test" }), { mode: 0o600 });
  return path;
}

async function withClone(paths: (root: string) => Readonly<Record<string, string>>,
  work: (clone: Readonly<{ workspace: string; person: RuntimeAdmission; sourceBrowserRoot: string }>) => void) {
  const source = await createBoundProfileFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-clone-settings-")));
  try {
    const profileId = source.admission.profileBinding.profileId;
    saveSettings(source.admission, paths(root));
    holdForShutdown(source.admission);
    const sourceBrowserRoot = activeState(source.admission).paths.browserProfileRoot;
    await source.closeController();
    const workspace = join(root, "clone");
    mkdirSync(workspace, { mode: 0o700 });
    copyDisposableProfile(source.workspace, workspace, "tracker");
    rebindControlWorkspace(workspace, workspace);
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    let machine: RuntimeAdmission | undefined, person: RuntimeAdmission | undefined;
    try {
      await upgradeRegisteredPersonStores(workspace, lifetime, host);
      machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      person = machine.profiles.admitProfile(profileId);
      work({ workspace, person, sourceBrowserRoot });
    } finally { person?.release(); machine?.release(); await lifetime.close(); }
  } finally { await source.close(); rmSync(root, { recursive: true, force: true }); }
}

function rebase(workspace: string, person: RuntimeAdmission) {
  return rebaseCloneSettings({ person, workspace, host, owner: "clone-settings-test" });
}

function outsidePaths(root: string) {
  const downloadsDir = join(root, "downloads");
  mkdirSync(downloadsDir, { mode: 0o700 });
  return { downloadsDir, duoExtensionDir: extensionDirectory(join(root, "extension")) };
}

it("makes a clone that carries an outside browser root and saved paths ready for sign-in", async () => {
  await withClone(outsidePaths, ({ workspace, person, sourceBrowserRoot }) => {
    const copied = activeState(person).paths.browserProfileRoot;
    assert.equal(copied, sourceBrowserRoot);
    assert.throws(() => assertProfileBrowserRoot(person, copied), { code: "PROFILE_BROWSER_ROOT_REFUSED" });

    assert.deepEqual(rebase(workspace, person), ["downloadsDir", "duoExtensionDir"]);

    const rebased = activeState(person);
    assert.equal(rebased.paths.browserProfileRoot, join(person.stateRoot, "browsers"));
    assertProfileBrowserRoot(person, rebased.paths.browserProfileRoot);
    assert.ok(rebased.paths.downloadsDir.startsWith(workspace));
    assert.equal(rebased.paths.duoExtensionDir, resolveConfigWithProvenance({}, host).config.paths.duoExtensionDir);
    assert.equal(rebased.saved.paths, undefined);
  });
});

it("keeps the installation's extension path when the clone saved no override", async () => {
  await withClone(() => ({}), ({ workspace, person }) => {
    assert.deepEqual(rebase(workspace, person), []);
    const rebased = activeState(person);
    assert.equal(rebased.paths.duoExtensionDir, resolveConfigWithProvenance({}, host).config.paths.duoExtensionDir);
    assert.equal(rebased.paths.browserProfileRoot, join(person.stateRoot, "browsers"));
  });
});

it("leaves the clone's active snapshot, saved revision and admission unchanged when the settings command refuses", async () => {
  await withClone(outsidePaths, ({ workspace, person }) => {
    const before = activeState(person);
    assert.equal(before.admission.state, "draining");
    refusal.next = true;
    try {
      assert.throws(() => rebase(workspace, person), { message: "clone-settings-test-clone-path-reset-refused" });
    } finally { refusal.next = false; }
    assert.deepEqual(activeState(person), before);
  });
});
