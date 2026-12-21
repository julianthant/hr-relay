import { isDeepStrictEqual } from "node:util";
import { convertedState, historicalSource } from "../../../../scripts/proof/accounts-upgrade-proof.js";
import { createCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { validateDuoKeyPair } from "../../../../src/backend/storage/configuration/duo-signing.js";
import { DuoCredentialRecordSchema } from "../../../../src/models/config/duo-credential-store.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { appendFileSync, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi, type TestContext } from "vitest";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/profile-session-routes.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { ErrorCatalogCodeSchema } from "../../../../src/models/failures/error-catalog.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as processClosure from "../../../../src/backend/storage/maintenance/process-closure.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { archiveBytes, completedControlUpgradeGroup } from "../../../support/fixtures/storage/completed-control-upgrade-archive.js";
import { BOUND_FIXTURE_SIGN_IN } from "../../../support/helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../../support/helpers/backend/profile-session-world.js";

function withDatabase<T>(machine: RuntimeAdmission, profileId: string, read: (database: AuthorityDatabase) => T) {
  const owner = machine.profiles.admitProfile(profileId);
  try {
    const database = AuthorityDatabase.open(owner, { path: join(owner.stateRoot, "state.db"), busyTimeoutMs: 1000,
      migrationOwner: "login-conversion" }, { clock: systemClock });
    try { return read(database); } finally { database.close(); }
  } finally { owner.release(); }
}
function verifyUniversityAccess(machine: RuntimeAdmission, profileId: string) {
  const admission = machine.profiles.admitProfile(profileId);
  try {
    const { entries } = createCredentialStore({ admission, stateRoot: admission.stateRoot }).read();
    assert.ok(entries.ucpathUserId?.value === BOUND_FIXTURE_SIGN_IN.email, "university identity changed");
    assert.ok(entries.ucpathPassword?.value === BOUND_FIXTURE_SIGN_IN.password, "protected password changed");
    const frame = createCanonicalCredentials(admission).readRecord("duo");
    assert.ok(frame, "Duo record unavailable");
    const { credentials } = DuoCredentialRecordSchema.parse(frame.value);
    const [key] = credentials;
    assert.ok(credentials.length === 1 && key?.state === "ready", "Duo enrollment unavailable");
    validateDuoKeyPair(key.privateKeyPkcs8, key.publicKeySpki);
  } finally { admission.release(); }
}
async function seedHistory(machine: RuntimeAdmission, profileId: string) {
  const admission = machine.profiles.admitProfile(profileId);
  try {
    const context = composeSelectedProfileStorage({
      machineAdmission: machine, admission, credentials: createCredentialStore({ admission, stateRoot: admission.stateRoot }),
      hostFacts: { primaryDisplay: null }, clock: systemClock,
    });
    try {
      const { authority } = context.database;
      const config = authority.runtimeConfig.get();
      assert.ok(config);
      const snapshot = authority.configSnapshots.get(config.configSnapshotId);
      assert.ok(snapshot && snapshot.config.paths.browserProfileRoot === join(admission.stateRoot, "browsers"), "unbound profile snapshot");
      const runId = crypto.randomUUID();
      const record = RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, runId, itemId: runId,
        descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
        configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId } });
      authority.runs.enqueue(record);
      return { runId, config, snapshot, record: authority.runs.get(runId) };
    } finally {
      context.sessionBackups.requestCancellation();
      try { await context.account.close(); }
      finally { context.database.close(); }
    }
  } finally { admission.release(); }
}
async function fixture(history = false, loginFree = false, blank = false) {
  const world = await createProfileSessionWorld(), session = world.open();
  const active = blank ? session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() })
    : await world.signUp(session, {
      firstName: "Test", lastName: "Person", ...BOUND_FIXTURE_SIGN_IN, createdAt: "2026-09-06T12:00:00.000Z",
    });
  assert.ok(active.state === "active");
  const lifetime = world.machine.lifetime, workspace = world.machine.readInstallationContext()?.workspace;
  assert.ok(lifetime instanceof RuntimeLifetimeLock && workspace !== undefined);
  const run = history ? await seedHistory(world.machine, active.profileId) : undefined;
  await session.close();
  world.machine.release();
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const paths = stoppedLoginStore(world.machineRoot, workspace, loginFree);
  const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  onTestFinished(() => census.mockRestore());
  const convert = async () => (await RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime, { convertPredecessor: true })).release();
  const backupDirectory = join(world.machineRoot, "profiles", active.profileId, "backups", "authority");
  const start = () => RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
  const open = () => acquireEntrypointAdmission(workspace, "shared", lifetime);
  const protectedFiles = () => ({ ...world.credentialBytes(active.profileId),
    duo: readFileSync(join(paths.machine, "duo-credentials", active.profileId + ".json"), "base64"),
    database: readFileSync(join(world.machineRoot, "profiles", active.profileId, "state.db"), "base64") });
  return { ...paths, start, convert, backupDirectory, census, open, protectedFiles, workspace, lifetime, active, run };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function completedArchive(f: Fixture) {
  const directory = join(dirname(f.intent), "profile-control-upgrades");
  privatePath.createPrivateDirectory(directory, { mode: 0o700 });
  const { receiptPath } = completedControlUpgradeGroup(directory, f.current.installationId, 10);
  return { directory, receiptPath, bytes: () => archiveBytes(directory) };
}
function loginEvidence(f: Fixture, exclude?: string) {
  const operations = join(f.machine, "operations");
  const paths = [f.registry, f.witness, f.marker, f.intent, join(dirname(f.intent), ".login-removal.stage"),
    join(f.machine, "profile-verifiers.json"), join(f.machine, "profile-pepper"), join(f.machine, "authority-seal-key"),
    ...(existsSync(operations) ? readdirSync(operations).sort().map(name => join(operations, name)) : [])];
  return paths.filter(path => path !== exclude).map(path => existsSync(path) ? readFileSync(path) : undefined);
}
const verifierStageName = ".verifier.01234567-89ab-4def-8123-456789abcdef.tmp";
const retainedVerifierStage = /profile-login-upgrade-retained-verifier-stage/u;
function retainedStageEvidence(f: Fixture, stage: string) {
  const control = dirname(f.intent), nodes = (dir: string) => readdirSync(dir).sort();
  const witness = `stopped-store-${f.active.profileId}`;
  const { dev, ino, mode, nlink, size, ctimeNs, mtimeNs } = lstatSync(stage, { bigint: true });
  const backups = existsSync(f.backupDirectory) ? nodes(f.backupDirectory).map(name => [name, readFileSync(join(f.backupDirectory, name))]) : undefined;
  return { stage: { dev, ino, mode, nlink, size, ctimeNs, mtimeNs }, backups, controls: loginEvidence(f), protected: f.protectedFiles(),
    publication: existsSync(join(control, "profile-publication.json")) ? readFileSync(join(control, "profile-publication.json")) : undefined,
    stoppedWitness: [join(f.machine, `${witness}.json`), join(control, `${witness}.pin`), join(control, `${witness}.enrolled`)].map(path => readFileSync(path)),
    machineEntries: nodes(f.machine), controlEntries: nodes(control) };
}
it.each(["predecessor file", "malformed name", "dangling symlink"] as const)("holds marker 10 with a retained verifier stage (%s)", async kind => {
  const f = await fixture();
  const bytes = readFileSync(join(f.machine, "profile-verifiers.json"));
  const name = kind === "malformed name" ? verifierStageName.replace("4def", "1def") : verifierStageName;
  const stage = join(f.machine, name), missing = join(f.machine, "absent-verifier-target");
  if (kind === "dangling symlink") symlinkSync(missing, stage);
  else writeFileSync(stage, bytes, { flag: "wx", mode: 0o600 });
  const before = retainedStageEvidence(f, stage);
  const hold = kind === "malformed name" ? /profile-login-upgrade-retained-verifier-stage:malformed-name/u : retainedVerifierStage;
  await assert.rejects(f.convert, hold);
  assert.deepEqual(retainedStageEvidence(f, stage), before);
  if (kind === "dangling symlink") {
    assert.equal(readlinkSync(stage), missing);
    assert.equal(existsSync(missing), false);
  } else assert.deepEqual(readFileSync(stage), bytes);
});
it("holds marker 11 admission with an orphaned verifier stage", async () => {
  const f = await fixture(), canonical = join(f.machine, "profile-verifiers.json");
  const bytes = readFileSync(canonical), stage = join(f.machine, verifierStageName);
  await f.convert();
  assert.equal(existsSync(canonical), false);
  assert.equal(existsSync(f.intent), false);
  writeFileSync(stage, bytes, { flag: "wx", mode: 0o600 });
  const before = retainedStageEvidence(f, stage);
  assert.throws(f.open, retainedVerifierStage);
  assert.throws(f.start, retainedVerifierStage);
  assert.deepEqual(retainedStageEvidence(f, stage), before);
  assert.deepEqual(readFileSync(stage), bytes);
});
it.each(["stage", "registry", "marker"] as const)("holds login conversion resume with a verifier stage after %s publication", async target => {
  const f = await fixture(), replace = privatePath.replacePrivateFile;
  const bytes = readFileSync(join(f.machine, "profile-verifiers.json"));
  const journalStage = join(dirname(f.intent), ".login-removal.stage");
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    if (target === "stage" && stage === journalStage) throw new Error("synthetic stop");
    replace(stage, path);
    if (target !== "stage" && path === f[target]) throw new Error("synthetic stop");
  });
  try { await assert.rejects(f.convert, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(target === "stage" ? journalStage : f.intent));
  const stage = join(f.machine, verifierStageName);
  writeFileSync(stage, bytes, { flag: "wx", mode: 0o600 });
  const before = retainedStageEvidence(f, stage);
  await assert.rejects(f.convert, retainedVerifierStage);
  assert.deepEqual(retainedStageEvidence(f, stage), before);
  assert.deepEqual(readFileSync(stage), bytes);
});
it.each(["state", "artifact"] as const)("refuses marker 10 conversion on a fenced %s root before changing evidence", async role => {
  const f = await fixture(), state = dirname(f.machine);
  const root = role === "state" ? state : join(state, "artifacts");
  writeFileSync(join(root, ".runtime-source-fence.json"), "retained", { flag: "wx", mode: 0o600 });
  const before = loginEvidence(f);
  assert.throws(f.start, /locator points to a fenced source/u);
  assert.deepEqual(loginEvidence(f), before);
  assert.ok(readFileSync(join(root, ".runtime-source-fence.json")).equals(Buffer.from("retained")));
});

it.each(["missing", "unreadable", "present"] as const)("holds marker 10 with %s person authority and no verified backup", async state => {
  const f = await fixture();
  const database = join(dirname(f.machine), "profiles", f.active.profileId, "state.db");
  if (state === "missing") unlinkSync(database);
  if (state === "unreadable") writeFileSync(database, "invalid synthetic database");
  const before = loginEvidence(f), source = existsSync(database) ? readFileSync(database) : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(f.start, /profile-login-upgrade-verified-authority-backup-required/u);
    assert.deepEqual(loginEvidence(f), before);
    assert.deepEqual(existsSync(database) ? readFileSync(database) : undefined, source);
  }
});

it("preserves a partial login publication when its authenticated journal is missing", async () => {
  const f = await fixture();
  renameSync(join(f.machine, "profile-pepper"), join(f.machine, "authority-seal-key"));
  const before = loginEvidence(f);
  assert.throws(f.start, /profile-login-upgrade-source-changed/u);
  assert.deepEqual(loginEvidence(f), before);
});
function restartWithoutConversion(f: Fixture) {
  const publish = vi.spyOn(privatePath, "replacePrivateFile");
  try {
    f.start();
    const watched = [f.intent, f.registry, f.witness, f.marker];
    assert.ok(!publish.mock.calls.some(([, path]) => watched.includes(path)), "conversion republished on restart");
  } finally { publish.mockRestore(); }
}
function verifyRecoveredWorkspace(f: Fixture) {
  const live = f.open();
  try {
    assert.deepEqual(live.readProfileRegistry(), f.current);
    verifyUniversityAccess(live, f.active.profileId);
    const run = f.run;
    assert.ok(run?.record);
    withDatabase(live, f.active.profileId, database => {
      assert.deepEqual(database.authority.runs.get(run.runId), run.record);
      assert.deepEqual(database.authority.runtimeConfig.get(), run.config);
      assert.ok(isDeepStrictEqual(database.authority.configSnapshots.get(run.config.configSnapshotId), run.snapshot), "stored snapshot changed");
    });
  } finally { live.release(); }
}

it("converts a locked one-person installation once under stopped custody without changing person bytes", async ({ task }) => {
  const f = await fixture(true), before = f.protectedFiles();
  const archive = completedArchive(f), retained = archive.bytes();
  const source = historicalSource(f);
  const listing = () => readdirSync(f.machine, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const old = listing();
  assert.ok(old.includes("profile-pepper") && old.includes("profile-verifiers.json"));
  assert.throws(f.open, /profile-control-upgrade-required/u);
  assert.throws(f.start, /profile-login-upgrade-verified-authority-backup-required/u);
  await f.convert();
  assert.ok(readdirSync(f.backupDirectory).some(name => name.endsWith(".manifest.json")));
  assert.deepEqual(listing(), [...old.filter(name => name !== "profile-pepper" && name !== "profile-verifiers.json"), "authority-seal-key"].sort());
  assert.equal(existsSync(f.intent), false);
  assert.deepEqual(archive.bytes(), retained);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  const controls = () => [f.registry, f.witness, f.marker].map(path => readFileSync(path));
  const once = controls(), converted = convertedState(f, source);
  restartWithoutConversion(f);
  assert.deepEqual(archive.bytes(), retained);
  assert.deepEqual(controls(), once);
  assert.deepEqual(convertedState(f, source), converted);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  verifyRecoveredWorkspace(f);
  await openConvertedWorkspace(f);
  Object.assign(task.meta, { workspaceUpgrade: { before: source.before, after: converted.after } });
});

it("holds an incomplete control archive before creating a person backup", async () => {
  const f = await fixture(), archive = completedArchive(f);
  unlinkSync(archive.receiptPath);
  const before = loginEvidence(f), retained = archive.bytes();
  const personBackups = () => existsSync(f.backupDirectory) ? archiveBytes(f.backupDirectory) : undefined;
  const backups = personBackups();
  await assert.rejects(f.convert, /profile-control-upgrade-archive-missing/u);
  assert.deepEqual(personBackups(), backups);
  assert.deepEqual(loginEvidence(f), before);
  assert.deepEqual(archive.bytes(), retained);
});

it("rechecks the archive after person backup and before creating the login journal", async () => {
  const f = await fixture(), archive = completedArchive(f), before = loginEvidence(f);
  f.census.mockImplementationOnce(() => {}).mockImplementationOnce(() => appendFileSync(archive.receiptPath, " "));
  await assert.rejects(f.convert, /profile-login-upgrade-archive-changed/u);
  assert.ok(readdirSync(f.backupDirectory).some(name => name.endsWith(".manifest.json")));
  assert.deepEqual(loginEvidence(f), before);
});

it("rechecks the archive between login stage sync and journal publication", async () => {
  const f = await fixture(), archive = completedArchive(f), sync = privatePath.fsyncPath;
  const journalStage = join(dirname(f.intent), ".login-removal.stage"), before = loginEvidence(f, journalStage);
  const mutate = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (path === journalStage) appendFileSync(archive.receiptPath, " ");
  });
  try { await assert.rejects(f.convert, /profile-login-upgrade-archive-changed/u); }
  finally { mutate.mockRestore(); }
  assert.ok(existsSync(journalStage));
  assert.deepEqual(loginEvidence(f, journalStage), before);
});

it.each(["stage", "marker"] as const)("holds a changed archive on resume after %s interruption", async target => {
  const f = await fixture(), archive = completedArchive(f), replace = privatePath.replacePrivateFile;
  const journalStage = join(dirname(f.intent), ".login-removal.stage");
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    if (target === "stage" && stage === journalStage) throw new Error("synthetic stop");
    replace(stage, path);
    if (target === "marker" && path === f.marker) throw new Error("synthetic stop");
  });
  try { await assert.rejects(f.convert, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(target === "stage" ? journalStage : f.intent));
  appendFileSync(archive.receiptPath, " ");
  const before = loginEvidence(f), retained = archive.bytes();
  await assert.rejects(f.convert, /profile-login-upgrade-archive-changed/u);
  assert.deepEqual(loginEvidence(f), before);
  assert.deepEqual(archive.bytes(), retained);
});

it.for(["stage", "intent", "registry", "witness", "marker"] as const)("recovers a stopped login conversion interrupted after %s publication", async (target, { task }) => {
  const f = await fixture(true), replace = privatePath.replacePrivateFile;
  const archive = completedArchive(f), retained = archive.bytes();
  const source = historicalSource(f), before = f.protectedFiles();
  const journalStage = join(dirname(f.intent), ".login-removal.stage");
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    if (target === "stage" && stage === journalStage) throw new Error("synthetic stop");
    replace(stage, path);
    if (target !== "stage" && path === f[target]) throw new Error("synthetic stop");
  });
  try { await assert.rejects(f.convert, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(target === "stage" ? journalStage : f.intent));
  assert.throws(f.open, /profile-control-upgrade-required/u);
  assert.throws(f.start, /profile-login-upgrade-verified-authority-backup-required/u);
  if (target === "marker") await assertMarkerRecoverySync(f);
  else await f.convert();
  assert.equal(existsSync(f.intent), false);
  assert.deepEqual(JSON.parse(readFileSync(f.registry, "utf8")), f.current);
  const recovered = convertedState(f, source);
  restartWithoutConversion(f);
  assert.deepEqual(archive.bytes(), retained);
  assert.deepEqual(convertedState(f, source), recovered);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  verifyRecoveredWorkspace(f);
  Object.assign(task.meta, { workspaceUpgrade: target });
});

async function assertMarkerRecoverySync(f: Fixture) {
  const sync = privatePath.fsyncPath, before = loginEvidence(f);
  const stop = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    if (path === f.machine && existsSync(f.intent)) throw new Error("synthetic sync stop");
    sync(path, mode);
  });
  try { await assert.rejects(f.convert, /synthetic sync stop/u); } finally { stop.mockRestore(); }
  assert.deepEqual(loginEvidence(f), before);
  const durable = new Set<string>();
  const observe = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (existsSync(f.intent)) durable.add(path);
  });
  try { await f.convert(); } finally { observe.mockRestore(); }
  assert.ok(durable.has(f.machine));
  assert.ok(durable.has(dirname(f.intent)));
}

it.each(["state", "artifact"] as const)("rechecks the %s root after backup and before publishing login removal", async role => {
  const f = await fixture(), before = loginEvidence(f), state = dirname(f.machine);
  const fence = join(role === "state" ? state : join(state, "artifacts"), ".runtime-source-fence.json");
  f.census.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    writeFileSync(fence, "retained", { flag: "wx", mode: 0o600 });
  });
  await assert.rejects(f.convert, /locator points to a fenced source/u);
  assert.deepEqual(loginEvidence(f), before);
  assert.ok(readdirSync(f.backupDirectory).some(name => name.endsWith(".manifest.json")));
});

it("preserves a published prefix when its verified person backup is missing", async () => {
  const f = await fixture(), replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    replace(stage, path);
    if (path === f.registry) throw new Error("synthetic stop");
  });
  try { await assert.rejects(f.convert, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  const manifests = readdirSync(f.backupDirectory).filter(name => name.endsWith(".manifest.json"));
  assert.equal(manifests.length, 1);
  const [name] = manifests;
  assert.ok(name);
  const manifest = join(f.backupDirectory, name);
  unlinkSync(manifest);
  const before = loginEvidence(f);
  await assert.rejects(f.convert, /profile-login-upgrade-verified-authority-backup-required/u);
  assert.deepEqual(loginEvidence(f), before);
  assert.deepEqual(readdirSync(f.backupDirectory).filter(name => name.endsWith(".manifest.json")), []);
});
it("refuses a damaged login upgrade backup before changing the stopped store", async ({ task }) => {
  const f = await fixture();
  const snapshot = () => [f.registry, f.witness, f.marker, join(f.machine, "profile-verifiers.json"),
    join(f.machine, "profile-pepper")].map(path => readFileSync(path, "base64")).join(".");
  const before = snapshot();
  writeFileSync(f.intent, "{", { flag: "wx", mode: 0o600 });
  assert.throws(f.start, /profile-login-upgrade-backup-changed/u);
  assert.ok(snapshot() === before);
  assert.ok(existsSync(f.intent));
  assert.equal(readFileSync(f.intent, "utf8"), "{");
  Object.assign(task.meta, { workspaceUpgrade: "damaged-backup" });
});
it("opens the converted person over HTTP and handles retired login operations as unknown routes", context => checkStoppedLoginRemoval("enrolled", context));
it.for(["never enrolled", "interrupted enrollment"] as const)("checks stopped login removal for an %s source", checkStoppedLoginRemoval);
async function checkStoppedLoginRemoval(standing: "enrolled" | "never enrolled" | "interrupted enrollment", { task }: TestContext) {
  const f = await fixture();
  const name = `stopped-store-${f.active.profileId}`, control = dirname(f.intent);
  const files = [join(f.machine, name + ".json"), join(control, name + ".pin"), join(control, name + ".enrolled")];
  if (standing !== "enrolled") files.forEach(path => unlinkSync(path));
  const before = f.protectedFiles(), seal = readFileSync(join(f.machine, "profile-pepper"));
  assert.throws(f.start, /profile-login-upgrade-verified-authority-backup-required/u);
  assert.equal(files.every(path => existsSync(path)), standing === "enrolled");
  if (standing === "interrupted enrollment") {
    const replace = privatePath.replacePrivateFile, pin = join(control, name + ".pin"), evidence = loginEvidence(f);
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
      replace(stage, path);
      if (path === pin) throw new Error("synthetic enrollment stop");
    });
    try { await assert.rejects(f.convert, /synthetic enrollment stop/u); } finally { stop.mockRestore(); }
    const pending = readFileSync(pin);
    const retry = f.convert();
    await assert.rejects(retry, /stopped-store-witness-missing/u);
    await assert.rejects(retry, { message: "stopped-store-witness-missing-initial-enrollment-interrupted" });
    assert.deepEqual(readFileSync(pin), pending);
    assert.deepEqual(loginEvidence(f), evidence);
    assert.deepEqual(f.protectedFiles(), before);
    return;
  }
  await f.convert();
  assert.ok(files.every(path => existsSync(path)));
  assert.deepEqual(readFileSync(join(f.machine, "authority-seal-key")), seal);
  assert.deepEqual(f.protectedFiles(), before);
  await openConvertedWorkspace(f, true);
  if (standing === "enrolled") Object.assign(task.meta, { workspaceUpgrade: "direct-open" });
}
async function openConvertedWorkspace(f: Fixture, checkRetiredRoutes = false) {
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const app = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.open(), isolation: rebuildRuntimeIsolation,
    repoRoot: f.workspace, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  try {
    const origin = `http://127.0.0.1:${app.port}`, base = `${origin}/api/v1/profile`;
    const opened = await fetch(`${base}/state`);
    const responseBody: unknown = await opened.json();
    const diagnostic = z.looseObject({ code: ErrorCatalogCodeSchema }).safeParse(responseBody);
    assert.equal(opened.status, 200, diagnostic.success ? diagnostic.data.code : "workspace open failed");
    const active = PublicProfileStateSchema.parse(responseBody);
    assert.ok(active.state === "active" && active.profileId === f.active.profileId);
    const credential = opened.headers.get("x-relay-session");
    assert.ok(credential);
    if (!checkRetiredRoutes) return;
    const post = async (path: string, body: unknown = {}) => {
      const response = await fetch(`${base}/${path}`, { method: "POST", body: JSON.stringify(body),
        headers: { origin, "content-type": "application/json", "x-relay-session": credential } });
      assert.equal(response.headers.has("x-relay-session"), false);
      return { status: response.status, body: await response.text() };
    };
    const unknown = await post("unknown");
    assert.equal(unknown.status, 401);
    for (const path of ["sign-up", "sign-in", "resume", "logout", "account/password", "account/username"]) {
      assert.deepEqual(await post(path), unknown);
    }
    const confirmation = { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch };
    for (const stale of [{ ...confirmation, expectedEpoch: active.epoch + 1 }, { ...confirmation, expectedProfileId: crypto.randomUUID() }]) {
      const refused = await post("delete-account", stale);
      assert.equal(refused.status, 409);
      assert.deepEqual(JSON.parse(refused.body), { state: "refused", code: "PROFILE_SESSION_STALE" });
    }
    const state = await fetch(`${base}/state`, { headers: { "x-relay-session": credential } });
    assert.deepEqual(PublicProfileStateSchema.parse(await state.json()), active);
  } finally { await app.stop(); }
}
it.each(["replacement", "mutation"])("rejects authority seal %s in the conversion proof", async change => {
  const f = await fixture();
  const source = historicalSource(f);
  await f.convert();
  convertedState(f, source);
  const path = join(f.machine, "authority-seal-key");
  const original = readFileSync(path);
  if (change === "replacement") {
    const stage = path + ".stage";
    privatePath.writePrivateStage(stage, original);
    privatePath.replacePrivateFile(stage, path);
    assert.ok(readFileSync(path).equals(original));
  } else {
    const changed = Buffer.from(original);
    changed.writeUInt8(original.readUInt8(0) ^ 1, 0);
    writeFileSync(path, changed);
  }
  assert.throws(() => convertedState(f, source), /authority-seal-changed/u);
});

it.each(["wrong key", "missing witness"] as const)("refuses marker 10 conversion with %s before publishing evidence", async fault => {
  const f = await fixture();
  const witness = join(f.machine, `stopped-store-${f.active.profileId}.json`);
  assert.ok(existsSync(witness));
  const backups = () => existsSync(f.backupDirectory) ? readdirSync(f.backupDirectory).sort() : undefined;
  if (fault === "wrong key") {
    const pepper = join(f.machine, "profile-pepper"), changed = readFileSync(pepper);
    changed[0] = changed.readUInt8(0) ^ 1;
    privatePath.writePrivateStage(pepper + ".stage", changed);
    privatePath.replacePrivateFile(pepper + ".stage", pepper);
  } else unlinkSync(witness);
  const before = loginEvidence(f), priorBackups = backups();
  await assert.rejects(f.convert, fault === "wrong key" ? /stopped-store-witness-invalid/u : /stopped-store-witness-missing/u);
  assert.deepEqual(loginEvidence(f), before);
  assert.deepEqual(backups(), priorBackups);
});

it("retains the journal when the predecessor witness disappears after marker publication", async () => {
  const f = await fixture(), replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    replace(stage, path);
    if (path === f.marker) throw new Error("synthetic stop");
  });
  try { await assert.rejects(f.convert, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  unlinkSync(join(f.machine, `stopped-store-${f.active.profileId}.json`));
  const before = loginEvidence(f);
  await assert.rejects(f.convert, /stopped-store-witness-missing/u);
  assert.deepEqual(loginEvidence(f), before);
});

it.each(["profile-pepper", "profile-verifiers.json"])("refuses a surviving %s after conversion", async name => {
  const f = await fixture(), source = historicalSource(f);
  await f.convert();
  const path = join(f.machine, name);
  writeFileSync(path, "unexpected", { flag: "wx", mode: 0o600 });
  assert.throws(() => convertedState(f, source), /upgrade-inventory-mismatch/u);
  assert.throws(f.start, /profile-login-upgrade-obsolete-files/u);
  assert.equal(readFileSync(path, "utf8"), "unexpected");
});

it("refuses missing verifier ownership without publishing the login conversion", async () => {
  const f = await fixture();
  const prior = readFileSync(f.registry);
  writeFileSync(join(f.machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: [] }));
  assert.throws(f.start, /profile-control-upgrade-verifier-membership/u);
  assert.ok(readFileSync(f.registry).equals(prior));
  assert.equal(existsSync(f.intent), false);
  assert.ok(existsSync(join(f.machine, "profile-pepper")));
});

it("converts a completed login-free setup without requiring a verifier", async () => {
  const f = await fixture(false, true);
  const before = f.protectedFiles();
  assert.throws(() => historicalSource(f), /historical-person-unproved/u);
  await f.convert();
  assert.deepEqual(JSON.parse(readFileSync(f.registry, "utf8")), f.current);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  assert.equal(existsSync(join(f.machine, "profile-verifiers.json")), false);
});

it("refuses a verifier on a login-free setup before publishing any conversion", async () => {
  const f = await fixture(false, true);
  const prior = readFileSync(f.registry);
  writeFileSync(join(f.machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: [{
    profileId: f.active.profileId, emailKey: "a".repeat(64), salt: "b".repeat(32), passwordVerifier: "c".repeat(64), consecutiveFailures: 0,
  }] }));
  assert.throws(f.start, /profile-control-upgrade-verifier-membership/u);
  assert.ok(readFileSync(f.registry).equals(prior));
  assert.equal(existsSync(f.intent), false);
  assert.ok(existsSync(join(f.machine, "profile-pepper")));
});

it("converts an unnamed workspace once without adding an identity or requiring a verifier", async () => {
  const f = await fixture(false, false, true);
  const registry = f.current;
  assert.equal(registry.profiles[0]?.registration.workspace, true);
  assert.throws(() => historicalSource(f), /historical-person-unproved/u);
  await f.convert();
  const once = readFileSync(f.registry);
  await f.convert();
  assert.deepEqual(readFileSync(f.registry), once);
  const machine = f.open();
  try {
    assert.deepEqual(machine.readProfileRegistry(), registry);
    assert.equal(machine.readProfileRegistry().profiles[0]?.firstName, undefined);
    assert.equal(existsSync(join(f.machine, "profile-verifiers.json")), false);
  } finally { machine.release(); }
});

it("refuses an unfinished named draft without rewriting its evidence or starting a workspace", async () => {
  const world = await createProfileSessionWorld();
  const lifetime = world.machine.lifetime, workspace = world.machine.readInstallationContext()?.workspace;
  assert.ok(lifetime instanceof RuntimeLifetimeLock && workspace !== undefined);
  const draft = world.machine.machine.beginProfileSignUp({
    firstName: "Test", lastName: "Person", createdAt: IsoInstantSchema.parse(systemClock.now().toISOString()), commandFingerprint: "a".repeat(64),
  });
  world.machine.release();
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const f = stoppedLoginStore(world.machineRoot, workspace);
  const path = join(f.machine, "operations", draft.operationId + ".json");
  const prior = { ...draft, emailKey: null };
  const witness = z.looseObject({ operations: z.array(z.unknown()).length(1) }).parse(JSON.parse(readFileSync(f.witness, "utf8")));
  const digest = createHash("sha256").update(canonicalJsonStringify(prior)).digest("hex");
  writeFileSync(path, JSON.stringify(prior));
  writeFileSync(f.witness, JSON.stringify({ ...witness, operations: [{ operationId: draft.operationId, digest }] }));
  const evidence = () => [path, f.registry, f.witness, f.marker, join(f.machine, "profile-pepper"), join(f.machine, "profile-verifiers.json")]
    .map(file => readFileSync(file));
  const before = evidence();
  assert.throws(() => RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release(), /profile-login-upgrade-unfinished-draft/u);
  assert.ok(evidence().every((bytes, index) => before[index] !== undefined && bytes.equals(before[index])));
  assert.equal(existsSync(f.intent), false);
});
