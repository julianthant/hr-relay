import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { assertStoppedReleaseControl } from "../../../../src/backend/storage/admission/release-control.js";
import * as closure from "../../../../src/backend/storage/maintenance/process-closure.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { mainInstallation, queueMissingWorkbookVersion } from "../../../support/fixtures/release/main-installation.js";

afterEach(() => { vi.restoreAllMocks(); });

function history(path: string, version: number) {
  return withReadonlyAuthoritySnapshot(path, database => {
    assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, version);
    return database.prepare("SELECT id, state, outcome, version, lifecycle_json FROM runs ORDER BY id").all();
  });
}

it("checks the stopped marker 9 installation without writing and opens its history and Duo after backed conversion", async () => {
  const { workspace, lifetime, machine, profileRoot, profileId, database, snapshot } = await mainInstallation();
  const census = vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  const duo = join(machine, "duo-credentials", profileId + ".json"), originalDuo = readFileSync(duo);
  const runs = history(database, 30), before = snapshot();
  assert.equal(runs.length, 1);
  assertStoppedReleaseControl(workspace, lifetime);
  assert.ok(census.mock.calls.length > 0);
  assert.deepEqual(snapshot(), before);
  const stopped = await RuntimeAdmission.issue.convertStoppedMachineControl(workspace, lifetime, { convertPredecessor: true });
  try {
    assert.ok(readdirSync(join(profileRoot, "backups", "authority")).some(name => name.endsWith(".sqlite.manifest.json")));
    assert.deepEqual(JSON.parse(readFileSync(join(machine, "profile-registry-version.json"), "utf8")), { schemaVersion: 11 });
    assert.deepEqual(history(database, 30), runs);
  } finally { stopped.release(); }
  const hostFacts = { primaryDisplay: null };
  await initializeRegisteredPersonStores(workspace, lifetime, hostFacts);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const runtime = composeProfileRuntime({ admission, hostFacts, clock: systemClock });
  try {
    const active = runtime.storage.session.openInstallationPerson({ at: systemClock.now().toISOString() });
    assert.ok(active.state === "active" && active.profileId === profileId);
    assert.equal(admission.readProfileRegistry().profiles[0]?.duoState, "ready");
    assert.ok(readFileSync(duo).equals(originalDuo));
    assert.deepEqual(history(database, CURRENT_AUTHORITY_SCHEMA_VERSION), runs);
  } finally { await runtime.logout.close(); admission.release(); }
});

it.each(["interrupted conversion", "partial enrollment", "damaged authority", "in use", "missing verifier"] as const)(
  "refuses stopped marker 9 with %s and preserves the source", async fault => {
    const { workspace, lifetime, machine, control, profileId, database, snapshot } = await mainInstallation();
    vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {
      if (fault === "in use") throw new Error("profile-process-closure-unproved");
    });
    if (fault === "interrupted conversion") writeFileSync(join(control, "security-key-only-upgrade.json"), "{}", { mode: 0o600 });
    if (fault === "partial enrollment") writeFileSync(join(control, `stopped-store-${profileId}.enrolled`), profileId, { mode: 0o600 });
    if (fault === "damaged authority") writeFileSync(database, "invalid SQLite");
    if (fault === "missing verifier") writeFileSync(join(machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: [] }));
    const before = snapshot();
    assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), { name: "ProductionStoragePreflightError" });
    assert.deepEqual(snapshot(), before);
  },
);

it("refuses marker 9 before publication when a run needs an unavailable workbook version", async () => {
  const { workspace, lifetime, database, snapshot } = await mainInstallation();
  vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  queueMissingWorkbookVersion(database);
  const before = snapshot();
  assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), (error: unknown) =>
    error instanceof Error && error.name === "ProductionStoragePreflightError"
    && error.cause instanceof Error && error.cause.message.includes("workbook-no-versions-historical-reference-unresolvable"));
  assert.deepEqual(snapshot(), before);
});
