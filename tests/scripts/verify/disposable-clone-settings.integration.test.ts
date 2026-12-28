import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, vi } from "vitest";
import { adoptCopiedBrowserRoot, rebaseCloneSettings } from "../../../scripts/verify/disposable-clone-settings.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../../../scripts/verify/prelogin-rehearsal.js";
import { assertProfileBrowserRoot } from "../../../src/backend/app/composition/profile-credential-inventory.js";
import { upgradeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { activeState, holdAdmission, saveSettings } from "../../support/helpers/backend/copied-profile-settings.js";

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

function extensionDirectory(path: string): string {
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "workflow-manifest.json"), JSON.stringify({ manifest_version: 3, name: "clone-settings-test" }), { mode: 0o600 });
  return path;
}

async function withClone(paths: (root: string) => Readonly<Record<string, string>>,
  work: (clone: Readonly<{ workspace: string; person: RuntimeAdmission; source: string; sourceBrowserRoot: string }>) => void,
  hold: "shutdown" | "update" = "shutdown") {
  const source = await createBoundProfileFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-clone-settings-")));
  try {
    const profileId = source.admission.profileBinding.profileId;
    saveSettings(source.admission, paths(root));
    holdAdmission(source.admission, hold);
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
      work({ workspace, person, source: source.workspace, sourceBrowserRoot });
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

function adopt(workspace: string, person: RuntimeAdmission, sourceWorkspace: string) {
  return adoptCopiedBrowserRoot({ person, workspace, sourceWorkspace, host, owner: "clone-settings-test" });
}

it("moves the browser folder copied from the named source once and keeps the saved settings", async () => {
  await withClone(() => ({}), ({ workspace, person, source, sourceBrowserRoot }) => {
    const copied = activeState(person);
    assert.equal(copied.paths.browserProfileRoot, sourceBrowserRoot);

    assert.equal(adopt(workspace, person, source), true);

    const adopted = activeState(person);
    assert.equal(adopted.paths.browserProfileRoot, join(person.stateRoot, "browsers"));
    assertProfileBrowserRoot(person, adopted.paths.browserProfileRoot);
    assert.deepEqual(adopted.saved, copied.saved);
    assert.equal(adopted.revision, copied.revision);

    assert.equal(adopt(workspace, person, source), false);
    assert.deepEqual(activeState(person), adopted);
  });
});

it("leaves a browser folder from another workspace for the root check to refuse", async () => {
  await withClone(() => ({}), ({ workspace, person, source }) => {
    const copied = activeState(person);
    assert.equal(adopt(workspace, person, `${source}-other`), false);
    assert.deepEqual(activeState(person), copied);
    assert.throws(() => assertProfileBrowserRoot(person, copied.paths.browserProfileRoot), { code: "PROFILE_BROWSER_ROOT_REFUSED" });
  });
});

it("refuses a saved outside path without clearing it or changing the copy", async () => {
  await withClone(outsidePaths, ({ workspace, person, source }) => {
    const copied = activeState(person);
    assert.throws(() => adopt(workspace, person, source), { message: "clone-settings-test-external-settings-path-refused" });
    assert.deepEqual(activeState(person), copied);
  });
});

it("refuses to move the browser folder past an admission hold that shutdown did not place", async () => {
  await withClone(() => ({}), ({ workspace, person, source }) => {
    const held = activeState(person);
    assert.throws(() => adopt(workspace, person, source), { message: "clone-settings-test-admission-held" });
    assert.deepEqual(activeState(person), held);
  }, "update");
});

it.each(["update", "logout"] as const)("keeps an adjusted copy unchanged when a later %s hold is in place", async hold => {
  await withClone(() => ({}), ({ workspace, person, source }) => {
    assert.equal(adopt(workspace, person, source), true);
    holdAdmission(person, hold);
    const held = activeState(person);
    assert.throws(() => adopt(workspace, person, source), { message: "clone-settings-test-admission-held" });
    assert.deepEqual(activeState(person), held);
  });
});

it("keeps an adjusted copy unchanged when a later saved path leaves the copy", async () => {
  await withClone(() => ({}), ({ workspace, person, source }) => {
    assert.equal(adopt(workspace, person, source), true);
    saveSettings(person, outsidePaths(dirname(workspace)));
    const saved = activeState(person);
    assert.throws(() => adopt(workspace, person, source), { message: "clone-settings-test-external-settings-path-refused" });
    assert.deepEqual(activeState(person), saved);
  });
});
