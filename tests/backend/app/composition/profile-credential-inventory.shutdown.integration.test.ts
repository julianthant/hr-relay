import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { PassThrough } from "node:stream";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileSessionPorts } from "../../../../src/backend/profiles/profile-session.js";
import { reconcileStoppedLogout } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { dashboardStopCauses } from "../../../../src/backend/app/bootstrap/process-crash.js";
import { composeProfileClosureInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { closeArtifactWrites, createContentAddressedArtifactWriter, decodeStoredArtifact } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../support/helpers/database-foundation/fixtures.js";
import { stopSyntheticDatabaseWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { buildOcrSourceManifest, ocrPageInputs } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { donePage, READING_ID } from "../../../support/fixtures/ocr/source-pages.js";
import { manualClock, systemClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

async function shutdownFixture() {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const hostFacts = { primaryDisplay: null }, credentials = boundProfileCredentials(f.admission);
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials, clock, hostFacts });
  const inventory = composeProfileClosureInventory({ admission: f.admission, database: context.database, clock, hostFacts });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    await context.account.close();
    context.database.close();
    stopped = true;
  };
  return { f, context, inventory, stop, close: async () => { await stop(); await f.close(); } };
}

it("shutdown waits for evidence publication to remove its temporary hard link and refuses a lasting second link", async () => {
  const { f, context, inventory, close } = await shutdownFixture();
  const bytes = Buffer.from("synthetic evidence"), digest = createHash("sha256").update(bytes).digest("hex");
  const path = join(f.admission.artifactRoot, `${digest}.artifact`);
  const custody = context.database.custody, read = custody.readProfileResourceCustody.bind(custody);
  const spy = vi.spyOn(custody, "readProfileResourceCustody");
  let shutdown: Promise<{ error: unknown } | void> | undefined;
  try {
    const writer = createContentAddressedArtifactWriter({
      admission: f.admission,
      injectFault(step) {
        if (step !== "published") return;
        assert.equal(lstatSync(path).nlink, 2);
        const { ref } = decodeStoredArtifact(JSON.parse(readFileSync(path, "utf8")), digest);
        spy.mockImplementation(() => ({ ...read(), artifactReferences: [ref] }));
        shutdown = inventory.prepareShutdown().catch((error: unknown) => ({ error }));
        assert.equal(lstatSync(path).nlink, 2);
      },
    });
    await writer.put(bytes, { mediaType: "text/plain" });
    assert.ok(shutdown);
    assert.equal(lstatSync(path).nlink, 1);
    const refusal = await shutdown;
    if (refusal) throw refusal.error;
    const lateWriter = createContentAddressedArtifactWriter({ admission: f.admission });
    await assert.rejects(lateWriter.put(bytes, { mediaType: "text/plain" }), /artifact-writer-closed/u);
    linkSync(path, join(f.admission.artifactRoot, "second-link"));
    await assert.rejects(inventory.prepareShutdown(), (error: unknown) =>
      error instanceof Error && error.message === "profile-inventory-path-unsafe"
      && error.cause instanceof Error && error.cause.message === "profile-inventory-link-count");
  } finally {
    spy.mockRestore();
    await close();
  }
});

it("shuts down after a committed screenshot fails readback while its staging link is still present", async () => {
  const f = await foundationFixture();
  try {
    const { admission } = f.profile;
    const bytes = Buffer.from("synthetic screenshot");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const path = join(admission.artifactRoot, `${digest}.artifact`);
    const bundles = f.db.authority.diagnosticBundles;
    const readError = new Error("committed-read-failed");
    const service = createDiagnosticCaptureService({
      artifacts: createContentAddressedArtifactWriter({ admission }),
      clock: f.clock, ids: { uuid: randomUUID },
      authority: { diagnosticBundles: { ...bundles, get(id) {
        assert.equal(bundles.get(id)?.attachments[0]?.digest, digest);
        assert.equal(lstatSync(path).nlink, 2);
        throw readError;
      } } },
    });
    await assert.rejects(service.capture({
      trigger: "operator-request", requestedBy: "local-operator", runId: f.run.envelope.runId,
      configFingerprint: f.snapshot.fingerprint, descriptorFingerprint: f.run.envelope.contractFingerprint, fields: [],
      attachments: [{ kind: "screenshot", mediaType: "image/png", sensitivity: "restricted", bytes, width: 1, height: 1 }],
    }), (error: unknown) => error === readError);
    terminalizeFixtureFailure(f, f.run, failure());
    stopSyntheticDatabaseWorkers({ database: f.db, path: f.path });
    const inventory = composeProfileClosureInventory({ admission, database: f.db, clock: f.clock, hostFacts: { primaryDisplay: null } });
    await inventory.prepareShutdown();
    assert.equal(lstatSync(path).nlink, 1);
    const attachment = bundles.listByRun(f.run.envelope.runId)[0]?.attachments[0];
    assert.equal(attachment?.digest, digest);
    const saved = decodeStoredArtifact(JSON.parse(readFileSync(path, "utf8")), digest);
    assert.deepEqual(saved.bytes, Uint8Array.from(bytes));
    assert.equal(saved.ref.id, attachment?.artifactId);
  } finally {
    await f.dispose();
  }
});

function observeRemoval(path: string, late: string | undefined, replace: ((file: string) => void) | undefined) {
  let original: unknown;
  const stat = fs.lstatSync, observed = vi.spyOn(fs, "lstatSync").mockImplementation((file, options) => {
    try {
      const info = stat(file, options);
      if (file === late && info) unlinkSync(file);
      return info;
    } catch (error) {
      if (file !== path) throw error;
      original ??= error;
      replace?.(path);
      throw error;
    }
  });
  return { restore: () => observed.mockRestore(), original: () => original };
}

async function checkListedFiles(scenario: string, ...expected: number[]) {
  const { f, inventory, close } = await shutdownFixture();
  const logs = join(f.stateRoot, "logs"), path = join(logs, "boot.jsonl");
  const receipt = () => join(f.stateRoot, `.startup-inspection-${randomUUID()}.tmp`);
  const receipts = ["receipts", "staggered"].includes(scenario) ? [receipt(), receipt()] : [], late = scenario === "staggered" ? receipts.sort().pop() : undefined;
  const targets = [{ directory: receipts.length ? f.stateRoot : logs, files: receipts.length ? receipts : [path], listings: 0 }];
  if (scenario === "nested") targets.push({ directory: f.stateRoot, files: [receipt()], listings: 0 });
  const create = (file: string) => writeFileSync(file, "synthetic", { flag: "wx", mode: 0o600 });
  const observed = observeRemoval(path, late, scenario === "replaced" ? create : undefined);
  const list = fs.readdirSync, spy = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
    const target = targets.find(({ directory }) => directory === args[0]);
    if (!target) return list(...args);
    target.listings++;
    const { listings, files } = target;
    if (listings > 1 && scenario === "repeated") create(path);
    const entries = list(...args);
    if (scenario === "hard-linked") linkSync(path, join(f.stateRoot, "second-link"));
    else if (listings === 1 || scenario === "repeated") files.forEach(file => unlinkSync(file));
    return entries;
  });
  try {
    if (late) create(late);
    if (!receipts.length) mkdirSync(logs, { recursive: true, mode: 0o700 });
    for (const { files } of targets) files.forEach(create);
    syncBuiltinESMExports();
    if (["receipts", "staggered", "nested", "removed"].includes(scenario)) await inventory.prepareShutdown();
    else if (scenario === "logout") await assert.rejects(inventory.prepare(), { code: "ENOENT" });
    else if (scenario === "hard-linked") await assert.rejects(inventory.prepareShutdown(), /profile-inventory-path-unsafe/u);
    else if (scenario === "replaced") await assert.rejects(inventory.prepareShutdown(), /profile-inventory-directory-changed/u);
    else await assert.rejects(inventory.prepareShutdown(), error => error === observed.original() && error instanceof Error && "code" in error && error.code === "ENOENT");
    assert.deepEqual(targets.map(target => target.listings), expected);
  } finally {
    observed.restore(); spy.mockRestore();
    syncBuiltinESMExports();
    await close();
  }
}

it("shuts down when a root receipt and nested boot log disappear after their listings", () => checkListedFiles("nested", 2, 3));
it("shuts down when two temporary receipts disappear after the same directory listing", () => checkListedFiles("receipts", 2));
it("shuts down when a second receipt disappears after its first stat", () => checkListedFiles("staggered", 3));
it.each<[string, number]>([["removed", 2], ["repeated", 3], ["replaced", 1]])("rechecks a %s boot log during shutdown", checkListedFiles);
it.each(["hard-linked", "logout"])("keeps the strict boot log check for %s", scenario => checkListedFiles(scenario, 1));

it.skipIf(process.platform === "win32").each([
  ["artifacts", "link-count", "evidence"],
  ["credentials", "owner", "credential"],
  ["backups", "mode", "database"],
  ["browsers", "type", "browser"],
  ["logs", "symlink", "other"],
])("reports the %s refusal for %s without the entry name", async (folder, check, kind) => {
  const { f, inventory, close } = await shutdownFixture();
  const directory = join(f.stateRoot, folder);
  const path = join(directory, "invented-private-entry.bin");
  const stat = fs.lstatSync;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation((target, options) => {
    const info = stat(target, options);
    if (target !== path || info === undefined) return info;
    if (check === "link-count") info.nlink = 2;
    if (check === "owner") info.uid = Number(info.uid) + 1;
    if (check === "mode") info.mode = 0o100666;
    if (check === "type") info.isFile = () => false;
    if (check === "symlink") info.isSymbolicLink = () => true;
    return info;
  });
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, "synthetic", { flag: "wx", mode: 0o600 });
    syncBuiltinESMExports();
    await assert.rejects(inventory.prepareShutdown(), (error: unknown) => {
      const causes = dashboardStopCauses(error);
      assert.deepEqual(causes[0], { name: "ProfileInventoryRefused", code: "INTERNAL_FAILURE", origin: `unsafe-${check}-${kind}` });
      assert.ok(!JSON.stringify(causes).includes(f.stateRoot));
      assert.doesNotMatch(JSON.stringify(causes), /invented-private-entry/u);
      return true;
    });
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await close();
  }
});

it.each(["rollback", "second attachment"])("stops after screenshot publication fails at %s", async scenario => {
  const f = await foundationFixture({ sharedMachine: true });
  const { admission } = f.profile;
  try {
    let published = 0;
    const artifacts = createContentAddressedArtifactWriter({
      admission,
      injectFault(step) {
        if (step !== "published") return;
        published++;
        if (published === 2) throw new Error("second attachment");
      },
    });
    const service = createDiagnosticCaptureService({ artifacts, authority: f.db.authority, clock: f.clock, ids: { uuid: randomUUID } });
    const screenshot = (text: string) => ({
      kind: "screenshot" as const, mediaType: "image/png" as const, sensitivity: "restricted" as const, bytes: Buffer.from(text), width: 1, height: 1,
    });
    const request = {
      trigger: "operator-request" as const, requestedBy: "local-operator" as const, runId: f.run.envelope.runId,
      configFingerprint: f.snapshot.fingerprint, descriptorFingerprint: f.run.envelope.contractFingerprint, fields: [],
      attachments: [screenshot("first screenshot")],
    };
    if (scenario === "rollback") {
      const prepared = await service.prepare(request);
      try {
        assert.throws(() => f.db.withAuthorityTransaction(() => {
          service.persist(prepared);
          throw new Error("rollback");
        }), /rollback/u);
      } finally {
        service.discard(prepared);
      }
    } else {
      await assert.rejects(service.capture({ ...request, attachments: [...request.attachments, screenshot("next screenshot")] }), /second attachment/u);
    }
    assert.equal(published, scenario === "rollback" ? 1 : 2);
    assert.deepEqual(f.db.authority.diagnosticBundles.listByRun(f.run.envelope.runId), []);
    const names = fs.readdirSync(admission.artifactRoot);
    assert.equal(names.length, published * 2);
    for (const name of names) assert.equal(lstatSync(join(admission.artifactRoot, name)).nlink, 2);
    terminalizeFixtureFailure(f, f.run, failure());
    stopSyntheticDatabaseWorkers({ database: f.db, path: f.path });
    await composeProfileClosureInventory({ admission, database: f.db, clock: f.clock, hostFacts: { primaryDisplay: null } }).prepareShutdown();
    assert.deepEqual(fs.readdirSync(admission.artifactRoot), []);
  } finally {
    await f.dispose();
  }
});

async function abandonedScreenshot(pinned = false) {
  const fixture = await shutdownFixture();
  const { admission } = fixture.f;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const stage = await writer.stageDiagnostic(Buffer.from("abandoned screenshot"), { mediaType: "image/png" }, pinned ? "pinned" : "ordinary");
    let ref;
    try {
      ref = stage.publish();
    } finally {
      stage.release();
    }
    const root = admission.artifactRoot;
    const final = join(root, `${ref.sha256}.artifact`);
    const name = fs.readdirSync(root).find(entry => entry.endsWith(".diagnostic.tmp"));
    assert.ok(name);
    return { ...fixture, root, ref, final, stage: join(root, name) };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function referenceScreenshot(pair: Awaited<ReturnType<typeof abandonedScreenshot>>) {
  const writer = createContentAddressedArtifactWriter({ admission: pair.f.admission });
  const document = await writer.put(Buffer.from("synthetic source PDF"), { mediaType: "application/pdf" });
  const manifest = buildOcrSourceManifest(document, { pageCount: 1, pages: [{ sourcePage: 1, image: pair.ref }] });
  const [page] = ocrPageInputs(manifest, READING_ID);
  pair.context.database.authority.ocrExtractions.insert(donePage(page).output);
  return document;
}

it("keeps a referenced screenshot and removes only its staging name at shutdown", async () => {
  const pair = await abandonedScreenshot();
  try {
    const stored = readFileSync(pair.final);
    const document = await referenceScreenshot(pair);
    await pair.inventory.prepareShutdown();
    assert.deepEqual(readFileSync(pair.final), stored);
    assert.equal(lstatSync(pair.final).nlink, 1);
    assert.equal(fs.existsSync(pair.stage), false);
    unlinkSync(join(pair.root, `${document.sha256}.artifact`));
    await assert.rejects(pair.inventory.prepareShutdown(), /profile-inventory-artifact-missing/u);
    assert.deepEqual(readFileSync(pair.final), stored);
  } finally {
    await pair.close();
  }
});

it.each(["pinned", "replaced", "third link"])("refuses shutdown and preserves both names for a %s screenshot", async scenario => {
  const pair = await abandonedScreenshot(scenario === "pinned");
  try {
    if (scenario === "replaced") {
      unlinkSync(pair.final);
      writeFileSync(pair.final, readFileSync(pair.stage), { mode: 0o600 });
    }
    if (scenario === "third link") linkSync(pair.final, join(pair.root, "extra"));
    const before = fs.readdirSync(pair.root).map(name => [name, lstatSync(join(pair.root, name)).ino, readFileSync(join(pair.root, name))]);
    await assert.rejects(pair.inventory.prepareShutdown(), /profile-inventory-|diagnostic-stage-/u);
    assert.deepEqual(fs.readdirSync(pair.root).map(name => [name, lstatSync(join(pair.root, name)).ino, readFileSync(join(pair.root, name))]), before);
  } finally {
    await pair.close();
  }
});

it.each(["both names", "interrupted removal"])("repairs %s before a stopped profile upgrade checks its files", async scenario => {
  const pair = await abandonedScreenshot();
  const unlink = fs.unlinkSync;
  try {
    const profileId = pair.f.admission.profileBinding.profileId;
    const stored = readFileSync(pair.stage);
    if (scenario === "interrupted removal") {
      const spy = vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
        if (path === pair.stage) throw new Error("interrupted between removals");
        unlink(path);
      });
      try {
        syncBuiltinESMExports();
        await assert.rejects(pair.inventory.prepareShutdown(), /interrupted between removals/u);
        assert.equal(fs.existsSync(pair.final), false);
        assert.deepEqual(readFileSync(pair.stage), stored);
        assert.equal(lstatSync(pair.stage).nlink, 1);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    }
    await pair.stop();
    const restore = pair.f.machine.machine.acquireOfflineMaintenance();
    try {
      const owner = await pair.f.machine.upgrade.forStartupProfileUpgrade({
        browserClosure: profileBrowserClosure, profileId, restore, clock: systemClock, hostFacts: { primaryDisplay: null },
      });
      owner.release();
      assert.deepEqual(fs.readdirSync(pair.root), []);
    } finally {
      restore.release();
    }
  } finally {
    await pair.close();
  }
});

it.each(["old process", "unsupported maintenance"])("keeps both screenshot names after startup with %s", async scenario => {
  const pair = await abandonedScreenshot();
  const marker = join(pair.f.workspace, rebuildRuntimeIsolation.processLockRoot, "old-process");
  try {
    if (scenario === "old process") writeFileSync(marker, "fixture", { mode: 0o600 });
    else vi.spyOn(os, "platform").mockReturnValue("win32");
    syncBuiltinESMExports();
    const code = scenario === "old process" ? "RUNTIME_OLD_BUILD_ARTIFACTS" : "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE";
    await assert.rejects(pair.inventory.prepareShutdown(), { code });
    assert.equal(lstatSync(pair.stage).nlink, 2);
    assert.equal(lstatSync(pair.final).ino, lstatSync(pair.stage).ino);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    if (fs.existsSync(marker)) unlinkSync(marker);
    await pair.close();
  }
});

it("stops without maintenance or waiting for another admission's unpublished stream", async () => {
  const { f, inventory, close } = await shutdownFixture();
  const other = f.machine.profiles.admitProfile(f.admission.profileBinding.profileId);
  const stream = new PassThrough();
  const put = createContentAddressedArtifactWriter({ admission: other }).put(stream, { mediaType: "text/plain" });
  const platform = vi.spyOn(os, "platform").mockReturnValue("win32");
  try {
    syncBuiltinESMExports();
    const stopped = inventory.prepareShutdown().then(() => true);
    assert.equal(await Promise.race([stopped, new Promise<false>(resolve => setImmediate(() => resolve(false)))]), true);
    assert.deepEqual(fs.readdirSync(other.artifactRoot), []);
  } finally {
    platform.mockRestore();
    syncBuiltinESMExports();
    stream.end("fixture");
    try {
      await put;
    } finally {
      other.release();
      await close();
    }
  }
});

it("refuses logout while an owned stream survives cancellation", async () => {
  const { f, close } = await shutdownFixture();
  const stream = new PassThrough();
  const writer = createContentAddressedArtifactWriter({ admission: f.admission });
  const put = writer.put(stream, { mediaType: "text/plain" });
  try {
    const refused = assert.rejects(closeArtifactWrites(f.admission, "logout"), /diagnostic-stage-writers-active/u);
    await Promise.race([refused, new Promise<never>((_, reject) => setImmediate(() => reject(new Error("logout still waiting"))))]);
    await assert.rejects(writer.put(Buffer.from("late"), { mediaType: "text/plain" }), /artifact-writer-closed/u);
  } finally {
    stream.end("fixture");
    try {
      await put;
    } finally {
      await close();
    }
  }
});

async function settleScreenshotLogout(pair: Awaited<ReturnType<typeof abandonedScreenshot>>, browserClosure = profileBrowserClosure) {
  const { machine } = pair.f;
  await pair.stop();
  let database: AuthorityDatabase | undefined;
  const { session, settlement } = createProfileSessionPorts({
    machineRoot: machine.stateRoot, admission: machine, activity: { hasUnquiescedWork: () => false },
    prepareLogoutContinuation() {},
    prepareLogout(_id, owner) {
      database = AuthorityDatabase.open(owner, { path: pair.f.path, busyTimeoutMs: 250, migrationOwner: "screenshot-logout" });
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
    },
  });
  try {
    const active = session.openInstallationPerson({ at: "2026-10-21T12:00:00.000Z" });
    assert.equal(active.state, "active");
    const result = settlement.beginErasure(active.token, { at: "2026-10-21T12:01:00.000Z" });
    assert.ok(result.state === "cancelling" && result.operationId !== undefined && database !== undefined);
    const path = join(machine.stateRoot, "machine", "operations", `${result.operationId}.json`);
    const operation = LogoutOperationSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    const stopped = await database.logout.settlePendingLogout(machine, operation, { browserClosure, recover: reconcileStoppedLogout });
    return {
      admission: stopped.admission,
      complete: () => stopped.complete(),
      dispose() {
        stopped.dispose();
        session.close();
      },
    };
  } catch (error) {
    database?.close();
    session.close();
    throw error;
  }
}

it.each(["shutdown", "logout"])("keeps both screenshot names when an older profile replaces the database before %s repair", async scenario => {
  const pair = await abandonedScreenshot();
  const { path, workspace } = pair.f;
  const files = ["", "-wal", "-shm"].map(suffix => ({
    current: path + suffix, older: join(workspace, "older.db" + suffix), saved: join(workspace, "saved.db" + suffix),
  }));
  let stopped: Awaited<ReturnType<typeof settleScreenshotLogout>> | undefined;
  try {
    for (const file of files) if (fs.existsSync(file.current)) fs.copyFileSync(file.current, file.older);
    await referenceScreenshot(pair);
    if (scenario === "logout") stopped = await settleScreenshotLogout(pair);
    for (const file of files) {
      if (fs.existsSync(file.current)) fs.renameSync(file.current, file.saved);
      if (fs.existsSync(file.older)) fs.renameSync(file.older, file.current);
    }
    const repair = stopped === undefined ? pair.inventory.prepareShutdown() : stopped.admission.stopped.reclaimBeforeInventory();
    await assert.rejects(repair, /source-changed/u);
    assert.equal(lstatSync(pair.stage).nlink, 2);
    assert.equal(lstatSync(pair.final).ino, lstatSync(pair.stage).ino);
  } finally {
    for (const file of files) {
      if (fs.existsSync(file.saved)) fs.renameSync(file.saved, file.current);
    }
    stopped?.dispose();
    await pair.close();
  }
});

async function checkpointScreenshotSource(pair: Awaited<ReturnType<typeof abandonedScreenshot>>) {
  const { path } = pair.f;
  const checkpoint = new DatabaseSync(path);
  try {
    assert.equal(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
  } finally {
    checkpoint.close();
  }
  const before = readFileSync(path);
  await referenceScreenshot(pair);
  assert.deepEqual(readFileSync(path), before);
  return before;
}

it("keeps both screenshot names when the startup upgrade probe withdraws the only WAL reference", async () => {
  const pair = await abandonedScreenshot();
  const { path, machine, admission } = pair.f;
  try {
    const profileId = admission.profileBinding.profileId;
    const before = await checkpointScreenshotSource(pair);
    const wal = readFileSync(path + "-wal");
    assert.ok(wal.length > 32);
    await pair.stop();
    writeFileSync(path, before);
    writeFileSync(path + "-wal", wal, { mode: 0o600 });
    const probeClosed = vi.fn(async () => {
      fs.renameSync(path + "-wal", join(pair.f.workspace, "withdrawn-wal"));
      if (fs.existsSync(path + "-shm")) fs.renameSync(path + "-shm", join(pair.f.workspace, "withdrawn-shm"));
      assert.deepEqual(readFileSync(path), before);
    });
    const restore = machine.machine.acquireOfflineMaintenance();
    let unexpectedOwner: typeof admission | undefined;
    try {
      const upgrade = machine.upgrade.forStartupProfileUpgrade({
        browserClosure: { ...profileBrowserClosure, probeClosed }, profileId, restore, clock: systemClock, hostFacts: { primaryDisplay: null },
      });
      await assert.rejects(upgrade.then(owner => { unexpectedOwner = owner; }), /profile-stopped-upgrade-source-changed/u);
      assert.equal(probeClosed.mock.calls.length, 1);
      assert.equal(lstatSync(pair.stage).nlink, 2);
      assert.equal(lstatSync(pair.final).ino, lstatSync(pair.stage).ino);
    } finally {
      unexpectedOwner?.release();
      restore.release();
    }
  } finally {
    await pair.close();
  }
});

it("keeps both screenshot names when the logout completion probe rolls back the settled image in place", async () => {
  const pair = await abandonedScreenshot();
  const { path } = pair.f;
  const recovery = createBrowserSourceRecovery();
  let settled: Buffer | undefined;
  let stopped: Awaited<ReturnType<typeof settleScreenshotLogout>> | undefined;
  try {
    const before = await checkpointScreenshotSource(pair);
    const probeClosed = vi.fn(async () => {});
    stopped = await settleScreenshotLogout(pair, { ...profileBrowserClosure, probeClosed });
    settled = readFileSync(path);
    const inode = lstatSync(path).ino;
    probeClosed.mockImplementationOnce(async () => {
      writeFileSync(path, before);
      assert.equal(lstatSync(path).ino, inode);
    });
    await assert.rejects(stopped.complete(), (error: unknown) => {
      assert.ok(error instanceof AuthoritySourceClosureUnprovedError);
      recovery.retain(error);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "profile-logout-completion-source-changed");
      return true;
    });
    assert.deepEqual(readFileSync(path), before);
    assert.equal(lstatSync(pair.stage).nlink, 2);
    assert.equal(lstatSync(pair.final).ino, lstatSync(pair.stage).ino);
  } finally {
    await recovery.prove(async () => {
      if (settled !== undefined) writeFileSync(path, settled);
      stopped?.dispose();
      await pair.close();
    });
  }
});

it("lists the artifact root once without opening unrelated files when repair has no candidate", async () => {
  const { f, context, close } = await shutdownFixture();
  const { admission } = f;
  const writer = createContentAddressedArtifactWriter({ admission });
  try {
    const ref = await writer.put(Buffer.from("unrelated"), { mediaType: "text/plain" });
    const path = join(admission.artifactRoot, `${ref.sha256}.artifact`);
    const list = vi.spyOn(fs, "readdirSync");
    const open = vi.spyOn(fs, "openSync");
    const read = vi.spyOn(fs, "readFileSync");
    syncBuiltinESMExports();
    await admission.stopped.reclaimBeforeInventory(context.database);
    assert.equal(list.mock.calls.filter(([root]) => root === admission.artifactRoot).length, 1);
    assert.equal(open.mock.calls.some(([file]) => file === path), false);
    assert.equal(read.mock.calls.some(([file]) => file === path), false);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await close();
  }
});
