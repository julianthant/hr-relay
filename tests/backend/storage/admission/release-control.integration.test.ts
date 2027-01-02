import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { releaseFailureLine } from "../../../../scripts/release/release.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { assertStoppedReleaseControl } from "../../../../src/backend/storage/admission/release-control.js";
import * as closure from "../../../../src/backend/storage/maintenance/process-closure.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { readonlyAuthorityCopyPrefix, withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { runRecordColumns, runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { workbookFormats } from "../../../support/helpers/storage/ready-bound-upgrade.js";
import { JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { mainInstallation, shutdownBackup } from "../../../support/fixtures/release/main-installation.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function history(path: string, version: number) {
  return withReadonlyAuthoritySnapshot(path, database => {
    assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, version);
    return database.prepare("SELECT id, state, outcome, version, lifecycle_json FROM runs ORDER BY id").all();
  });
}

function watchRehearsal() {
  const create = vi.spyOn(privatePath, "createPrivateDirectory");
  return () => {
    const copies = create.mock.calls.map(([path]) => path).filter(path => path.includes(`${readonlyAuthorityCopyPrefix}${process.pid}-import-`));
    assert.equal(copies.length, 1);
    assert.equal(existsSync(copies[0]), false);
  };
}

function refusal(reason: string) {
  return (error: unknown) => {
    if (!(error instanceof Error) || error.name !== "ProductionStoragePreflightError"
      || !(error.cause instanceof Error) || !error.cause.message.includes(reason)) return false;
    const line = releaseFailureLine(error);
    if (reason === "profile-control-upgrade-verifier-membership") {
      assert.equal(line, "Release stopped. profile-control-upgrade-verifier-membership. Keep production stopped for recovery.\n");
    }
    if (["release-browser-custody-unproved", "release-sign-out-unfinished", "workbook-no-versions-historical-reference-unresolvable"].includes(reason)) {
      assert.ok(line.includes(reason));
      assert.match(line, /Open the installed version.*Control\+Q.*Pause all and quit.*run the release command again/u);
    }
    if (reason === "workbook-no-versions-historical-reference-unresolvable") assert.doesNotMatch(line, /[0-9a-f]{8}-[0-9a-f]{4}/u);
    return true;
  };
}

function queueMissingWorkbookVersion(path: string) {
  using database = new DatabaseSync(path);
  const run = runRecordFromRow(database.prepare("SELECT *, NULL AS pause_state FROM runs").get());
  const reference = workbookFormats.find(row => row.format === "named-keyed");
  assert.ok(reference);
  const bound = { schemaHash: deriveSchemaHash(reference.schema, "output"), value: JsonValueSchema.parse(reference.schema.parse(reference.value)) };
  const queued = runRecordColumns({ ...run, lifecycle: { state: "queued" }, input: { ...run.input, workbookReferences: [bound] } });
  database.prepare("UPDATE runs SET state='queued', outcome=NULL, lifecycle_json=? WHERE id=?").run(queued.lifecycle_json, run.envelope.runId);
}

function advanceStore(path: string, generation: boolean) {
  using db = new DatabaseSync(path);
  db.prepare("UPDATE database_states SET updated_at=?,authority_generation=authority_generation+?").run("2026-10-03T12:00:00.000Z", generation ? 1 : 0);
}

it.each([
  ["absent", undefined],
  ["damaged", "authority-backup-snapshot-digest-mismatch"],
  ["foreign", "backup-profile-binding-mismatch"],
  ["older", "release-backup-generation-mismatch"],
  ["different content", "release-backup-content-mismatch"],
] as const)(
  "requires a matching shutdown backup before promoting marker 9 with %s evidence", async (fault, reason) => {
    const { workspace, lifetime, profileRoot, database, snapshot } = await mainInstallation();
    vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
    if (fault !== "absent") {
      const path = shutdownBackup(profileRoot, fault === "foreign");
      if (fault === "damaged") {
        const bytes = readFileSync(path);
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(path, bytes);
      }
      if (fault === "older" || fault === "different content") advanceStore(database, fault === "older");
    }
    const before = snapshot();
    assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), (error: unknown) => {
      if (!refusal("release-matching-shutdown-backup-required")(error) || !(error instanceof Error) || !(error.cause instanceof AggregateError)) return false;
      const line = releaseFailureLine(error);
      assert.match(line, /release-matching-shutdown-backup-required.*Open the installed version.*Control\+Q.*Pause all and quit.*run the release command again/u);
      assert.match(line, /held at startup.*clean quit.*Keep production stopped for recovery/u);
      if (reason === undefined) return error.cause.errors.length === 0;
      assert.ok(line.includes(reason));
      return error.cause.errors.some((item: unknown) => item instanceof Error && item.message === reason);
    });
    assert.deepEqual(snapshot(), before);
  },
);

it("refuses marker 9 when temporary copies would land under the installation", async () => {
  const { workspace, lifetime, profileRoot, snapshot } = await mainInstallation();
  shutdownBackup(profileRoot);
  const before = snapshot();
  for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, profileRoot);
  assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), refusal("authority-backup-upgrade-temp-root-refused"));
  assert.deepEqual(snapshot(), before);
});

it("accepts the matching shutdown backup alongside earlier quits", async () => {
  const { workspace, lifetime, profileRoot, database, snapshot } = await mainInstallation();
  vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  shutdownBackup(profileRoot);
  advanceStore(database, true);
  shutdownBackup(profileRoot);
  const before = snapshot();
  assertStoppedReleaseControl(workspace, lifetime);
  assert.deepEqual(snapshot(), before);
});

it("checks the stopped marker 9 installation without writing and opens its history and Duo after backed conversion", async () => {
  const { workspace, lifetime, machine, profileRoot, profileId, database, snapshot } = await mainInstallation();
  const census = vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  const duo = join(machine, "duo-credentials", profileId + ".json"), originalDuo = readFileSync(duo);
  shutdownBackup(profileRoot);
  const assertRemoved = watchRehearsal();
  const runs = history(database, 30), before = snapshot();
  assert.equal(runs.length, 1);
  assertStoppedReleaseControl(workspace, lifetime);
  assertRemoved();
  assert.ok(census.mock.calls.length > 0);
  assert.deepEqual(snapshot(), before);
  const stopped = await RuntimeAdmission.issue.convertStoppedMachineControl(workspace, lifetime, { convertPredecessor: true });
  try {
    assert.ok(readdirSync(join(profileRoot, "backups", "authority")).some(name => name.endsWith(".sqlite.manifest.json") && !name.endsWith(".shutdown.sqlite.manifest.json")));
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
  } finally {
    await runtime.logout.close();
    admission.release();
  }
});

it("refuses stopped marker 9 with interrupted conversion and preserves the source", async () => {
  const { workspace, lifetime, control, profileRoot, snapshot } = await mainInstallation();
  shutdownBackup(profileRoot);
  vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  writeFileSync(join(control, "security-key-only-upgrade.json"), "{}", { mode: 0o600 });
  const before = snapshot();
  assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), (error: unknown) =>
    error instanceof Error && error.name === "ProductionStoragePreflightError"
    && error.cause instanceof Error && error.cause.message === "runtime-control: release-profile-control-interrupted");
  assert.deepEqual(snapshot(), before);
});

it.each([
  ["partial enrollment", "stopped-store-witness-missing"],
  ["wrong application", "existing database application_id 1 is not the HR authority store"],
  ["damaged authority", "file is not a database"],
  ["in use", "profile-process-closure-unproved"],
  ["missing verifier", "profile-control-upgrade-verifier-membership"],
  ["open browser", "release-browser-custody-unproved"],
  ["unfinished logout", "release-sign-out-unfinished"],
] as const)(
  "refuses stopped marker 9 with %s and preserves the source", async (fault, reason) => {
    const { workspace, lifetime, machine, control, profileId, profileRoot, database, snapshot } =
      await mainInstallation(fault === "open browser" || fault === "unfinished logout" ? fault : undefined);
    shutdownBackup(profileRoot);
    vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {
      if (fault === "in use") throw new Error("profile-process-closure-unproved");
    });
    if (fault === "partial enrollment") writeFileSync(join(control, `stopped-store-${profileId}.enrolled`), profileId, { mode: 0o600 });
    if (fault === "damaged authority") writeFileSync(database, "invalid SQLite");
    if (fault === "wrong application") {
      using db = new DatabaseSync(database);
      db.exec("PRAGMA application_id=1");
    }
    if (fault === "missing verifier") writeFileSync(join(machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: [] }));
    const before = snapshot();
    assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), refusal(reason));
    assert.deepEqual(snapshot(), before);
  },
);

it("refuses marker 9 before publication when a run needs an unavailable workbook version", async () => {
  const { workspace, lifetime, profileRoot, database, snapshot } = await mainInstallation();
  vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(() => {});
  queueMissingWorkbookVersion(database);
  shutdownBackup(profileRoot);
  const before = snapshot(), assertRemoved = watchRehearsal();
  assert.throws(() => assertStoppedReleaseControl(workspace, lifetime), refusal("workbook-no-versions-historical-reference-unresolvable"));
  assertRemoved();
  assert.deepEqual(snapshot(), before);
});
