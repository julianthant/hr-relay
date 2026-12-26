import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { withOfflineMaintenance, createBoundProfileFixture, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeStorageCommand } from "../../../../src/backend/transports/cli/storage-command.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireSharedRuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter, pendingDiagnosticArtifacts } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { upgradeStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthoritySchemaVersionError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { donePage, sourceFixture } from "../../../support/fixtures/ocr/source-pages.js";
import { insertUnboundOcrExtraction } from "../../../support/fixtures/storage/ocr-extractions.js";
import { OcrPageInputSchema } from "../../../../src/models/workflows/ocr/source-manifest.js";

const retainedFixtureOwners: unknown[] = [];

it.each(["unbound-source", "source-bound", "conflicting IDs", "conflicting sizes"] as const)("retains %s OCR bytes while reclaiming stopped diagnostic stages", async binding => {
  const profile = await createBoundProfileFixture();
  const admission = profile.admission, clock = manualClock(new Date("2026-01-01T12:00:00.000Z"));
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const bytes = Buffer.from("synthetic contact page 1");
    const shared = await writer.stageDiagnostic(bytes, { mediaType: "image/png" }, "ordinary");
    shared.publish();
    shared.release();
    const unrelated = await writer.stageDiagnostic(Buffer.from("unreferenced OCR stage"), { mediaType: "image/png" }, "ordinary");
    unrelated.publish();
    unrelated.release();
    const input = OcrPageInputSchema.parse({ ...sourceFixture(1).inputs[0], image: shared.ref });
    const reading = donePage(input).output;
    const database = AuthorityDatabase.open(admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "ocr-retention-proof" }, { clock, credentials: boundProfileCredentials(admission) });
    function storeUnbound() {
      const raw = new DatabaseSync(profile.path);
      try { return insertUnboundOcrExtraction(raw, reading.extraction); } finally { raw.close(); }
    }
    let stored;
    try {
      if (binding === "unbound-source") stored = storeUnbound();
      else stored = database.authority.ocrExtractions.insert(reading).record;
      if (binding === "conflicting IDs" || binding === "conflicting sizes") {
        const image = binding === "conflicting IDs" ? { ...input.image, id: sourceFixture(1).inputs[0].image.id } : { ...input.image, bytes: input.image.bytes + 1 };
        database.authority.ocrExtractions.insert(donePage({ ...input, image }).output);
      }
    } finally { database.close(); }
    const path = join(admission.artifactRoot, `${shared.ref.sha256}.artifact`), before = readFileSync(path);
    const databaseBytes = readFileSync(profile.path);
    const report = await withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission,
      { stateRoot: admission.stateRoot, processLockRoot: join(profile.workspace, rebuildRuntimeIsolation.processLockRoot), plan: false }, { clock, restore: operation }));
    assert.deepEqual(report.diagnostics, binding === "source-bound"
      ? { reclaimedStages: 2, retainedStages: 0, capacityWarning: false }
      : { reclaimedStages: 1, retainedStages: 1, capacityWarning: true });
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readFileSync(profile.path), databaseBytes);
    assert.equal(existsSync(join(admission.artifactRoot, `${unrelated.ref.sha256}.artifact`)), false);
    assert.deepEqual(pendingDiagnosticArtifacts(admission), binding === "source-bound" ? [] : [shared.ref]);
    const reopened = AuthorityDatabase.open(admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "ocr-retention-proof" }, { clock, credentials: boundProfileCredentials(admission) });
    try { assert.deepEqual(reopened.authority.ocrExtractions.get(stored.extractionId), stored); }
    finally { reopened.close(); }
  } finally { await profile.close(); }
});

{

it("uses the existing stopped upgrade maintenance door without changing authority or plan bytes", async () => {
  const profile = await createBoundProfileFixture();
  const root = profile.workspace;
  const clock = manualClock(new Date("2026-01-01T12:00:00.000Z"));
  const admission = profile.admission;
  const profileId = admission.profileBinding.profileId;
  let primary: { error: unknown } | undefined = undefined;
  const stateRoot = admission.stateRoot, artifactRoot = admission.artifactRoot;
  const input = { stateRoot, processLockRoot: join(root, rebuildRuntimeIsolation.processLockRoot), plan: false };
  async function checkSharedAdmission() {
    const sharedMachine = acquireSharedRuntimeAdmission(root, profile.lifetime);
    const sharedOwners: { machine: typeof sharedMachine; admission?: ReturnType<typeof sharedMachine.profiles.admitProfile>; profile: typeof profile; primary?: unknown } = {
      machine: sharedMachine, profile,
    };
    retainedFixtureOwners.push(sharedOwners);
    let sharedPrimary: { error: unknown } | undefined;
    try {
      const shared = sharedMachine.profiles.admitProfile(profileId);
      sharedOwners.admission = shared;
      await assert.rejects(withOfflineMaintenance(shared, operation => upgradeStorage(profileBrowserClosure,
        shared, input, { clock, restore: operation })), /exclusive installation authority required/u);
    } catch (error) { sharedPrimary = { error }; sharedOwners.primary = error; }
    if (!(sharedPrimary?.error instanceof AuthoritySourceClosureUnprovedError)) {
      try { sharedOwners.admission?.release(); sharedMachine.release(); }
      catch (cleanup) {
        throw retainAuthoritySourceClosure(sharedPrimary === undefined ? [cleanup] : [sharedPrimary.error, cleanup], {
          ...(sharedOwners.admission === undefined ? {} : { admission: sharedOwners.admission }), directory: sharedOwners,
        });
      }
    }
    if (sharedPrimary !== undefined) throw sharedPrimary.error;
  }
  try {
    const noWork = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade"], clock, { admission });
    assert.deepEqual(noWork, { output: `storage upgrade: already-upgraded (v${CURRENT_AUTHORITY_SCHEMA_VERSION} → v${CURRENT_AUTHORITY_SCHEMA_VERSION})
credentials: unchanged`, exitCode: 0 });
    const writer = createContentAddressedArtifactWriter({ admission });
    const ordinary = await writer.stageDiagnostic(Buffer.from("ordinary pending"), { mediaType: "application/json" }, "ordinary");
    ordinary.publish();
    const pinned = await writer.stageDiagnostic(Buffer.from("protected pending"), { mediaType: "application/json" }, "pinned");
    pinned.publish();
    const before = readdirSync(artifactRoot).sort();
    const databasePath = join(stateRoot, "state.db"), databaseBytes = readFileSync(databasePath);
    const inspection = AuthorityDatabase.stopped.inspectExistingReadOnly(admission, databasePath);
    const plan = await withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission, { ...input, plan: true }, { clock, restore: operation }));
    assert.equal(plan.state, "planned"); assert.equal(plan.diagnostics, undefined);
    assert.deepEqual(readdirSync(artifactRoot).sort(), before); assert.deepEqual(readFileSync(databasePath), databaseBytes);
    const live = admission.machine.acquireOfflineMaintenance(); live.consume();
    try { await assert.rejects(upgradeStorage(profileBrowserClosure, admission, input, { clock, restore: live }), /offline-maintenance-already-consumed/u);
      assert.deepEqual(readdirSync(artifactRoot).sort(), before); }
    finally { live.release(); }
    await assert.rejects(withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission, input,
      { clock, restore: operation })), /diagnostic-stage-writers-active/u);
    assert.deepEqual(readdirSync(artifactRoot).sort(), before);
    ordinary.release();
    pinned.release();
    const report = await withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission, input, { clock, restore: operation }));
    assert.deepEqual(report.diagnostics, { reclaimedStages: 1, retainedStages: 1, capacityWarning: true });
    assert.equal(existsSync(join(artifactRoot, `${ordinary.ref.sha256}.artifact`)), false);
    assert.equal(existsSync(join(artifactRoot, `${pinned.ref.sha256}.artifact`)), true);
    assert.deepEqual(pendingDiagnosticArtifacts(admission), [pinned.ref]);
    const cli = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade"], clock, { admission });
    assert.deepEqual(cli, { output: `storage upgrade: already-upgraded (v${CURRENT_AUTHORITY_SCHEMA_VERSION} → v${CURRENT_AUTHORITY_SCHEMA_VERSION})
credentials: unchanged
diagnostic stages: 0 reclaimed, 1 retained; retained evidence remains budget-accounted`, exitCode: 0 });
    assert.deepEqual(readFileSync(databasePath), databaseBytes);
    const after = AuthorityDatabase.stopped.inspectExistingReadOnly(admission, databasePath);
    assert.equal(after.authorityGeneration, inspection.authorityGeneration);
    assert.equal(after.authorityContentFingerprint, inspection.authorityContentFingerprint);
    try { admission.release(); profile.machine.release(); }
    catch (error) { throw retainAuthoritySourceClosure([error], { admission, directory: { profile } }); }
    await checkSharedAdmission();
  } catch (error) { primary = { error }; }
  if (primary?.error instanceof AuthoritySourceClosureUnprovedError) {
    retainedFixtureOwners.push({ profile, primary: primary.error });
    throw primary.error;
  }
  try { await profile.close(); }
  catch (cleanup) {
    throw retainAuthoritySourceClosure(primary === undefined ? [cleanup] : [primary.error, cleanup], { admission, directory: { profile } });
  }
  if (primary !== undefined) throw primary.error;
});
}

{

const fixtures: { cleanup(): void }[] = [];
const _afterEachFixture0 = () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
};
async function fixture() {
  const profile = await createBoundProfileFixture();
  const credentials = boundProfileCredentials(profile.admission);
  const owner = { profile, closureFailed: false };
  const databases = new Set<AuthorityDatabase>();
  const close = (database: AuthorityDatabase | DatabaseSync, primary?: unknown) => {
    try { database.close(); if (database instanceof AuthorityDatabase) databases.delete(database); }
    catch (error) {
      owner.closureFailed = true;
      const retained = retainAuthoritySourceClosure(primary === undefined ? [error] : [primary, error], { database, admission: profile.admission, directory: { profile } });
      retainedFixtureOwners.push({ owner, database, databases, retained });
      throw retained;
    }
  };
  const open = () => {
    try { const database = AuthorityDatabase.open(profile.admission, {path: profile.path,busyTimeoutMs:250,migrationOwner:"native-test"},
      { credentials });
        databases.add(database);
        return database; }
    catch (error) {
      if (error instanceof AuthoritySourceClosureUnprovedError) {
        owner.closureFailed = true; retainedFixtureOwners.push({ owner, error });
      }
      throw error;
    }
  };
  const result = { path: profile.path, open, close, async cleanup() {
    if (owner.closureFailed) return;
    for (const database of databases) close(database);
    try { await profile.close(); }
    catch (error) {
      owner.closureFailed = true;
      const retained = retainAuthoritySourceClosure([error], { admission: profile.admission, directory: { profile } });
      retainedFixtureOwners.push({ owner, databases, retained });
      throw retained;
    }
  } };
  fixtures.push(result);
  return result;
}
describe("native authority admission",()=>{
afterEach(_afterEachFixture0);

  it.each([0,1,CURRENT_AUTHORITY_SCHEMA_VERSION + 1,99])("refuses version %i without rewriting its header or retained rows",async version=>{
    const f=await fixture();f.close(f.open());
    const db=new DatabaseSync(f.path);
    let baseline: ReturnType<ReturnType<DatabaseSync["prepare"]>["all"]>;
    let primary: { error: unknown } | undefined;
    try {
      db.exec(`PRAGMA user_version=${String(version)}`);
      baseline=db.prepare("SELECT * FROM database_upgrades").all();
    } catch (error) { primary = { error }; throw error; }
    finally { f.close(db, primary?.error); }
    expect(f.open).toThrow(AuthoritySchemaVersionError);
    const after=new DatabaseSync(f.path,{readOnly:true});
    let afterPrimary: { error: unknown } | undefined;
    try {expect(after.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
      expect(after.prepare("SELECT * FROM database_upgrades").all()).toEqual(baseline);}
    catch (error) { afterPrimary = { error }; throw error; }
    finally {f.close(after, afterPrimary?.error);}
  });
});
}
