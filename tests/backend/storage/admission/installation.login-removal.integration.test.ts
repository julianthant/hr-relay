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
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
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
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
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
  const start = () => RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
  const open = () => acquireEntrypointAdmission(workspace, "shared", lifetime);
  const protectedFiles = () => ({ ...world.credentialBytes(active.profileId),
    duo: readFileSync(join(paths.machine, "duo-credentials", active.profileId + ".json"), "base64"),
    database: readFileSync(join(world.machineRoot, "profiles", active.profileId, "state.db"), "base64") });
  return { ...paths, start, open, protectedFiles, workspace, lifetime, active, run };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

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
  const source = historicalSource(f);
  const listing = () => readdirSync(f.machine, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const old = listing();
  assert.ok(old.includes("profile-pepper") && old.includes("profile-verifiers.json"));
  assert.throws(f.open, /profile-control-upgrade-required/u);
  f.start();
  assert.deepEqual(listing(), [...old.filter(name => name !== "profile-pepper" && name !== "profile-verifiers.json"), "authority-seal-key"].sort());
  assert.equal(existsSync(f.intent), false);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  const controls = () => [f.registry, f.witness, f.marker].map(path => readFileSync(path));
  const once = controls(), converted = convertedState(f, source);
  restartWithoutConversion(f);
  assert.deepEqual(controls(), once);
  assert.deepEqual(convertedState(f, source), converted);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  verifyRecoveredWorkspace(f);
  await openConvertedWorkspace(f);
  Object.assign(task.meta, { workspaceUpgrade: { before: source.before, after: converted.after } });
});

it.for(["registry", "witness", "marker"] as const)("recovers a stopped login conversion interrupted after %s publication", async (target, { task }) => {
  const f = await fixture(true), replace = privatePath.replacePrivateFile;
  const source = historicalSource(f), before = f.protectedFiles();
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
    replace(stage, path);
    if (path === f[target]) throw new Error("synthetic stop");
  });
  try { assert.throws(f.start, /synthetic stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  assert.throws(f.open, /profile-control-upgrade-required/u);
  f.start();
  assert.equal(existsSync(f.intent), false);
  assert.deepEqual(JSON.parse(readFileSync(f.registry, "utf8")), f.current);
  const recovered = convertedState(f, source);
  restartWithoutConversion(f);
  assert.deepEqual(convertedState(f, source), recovered);
  assert.ok(JSON.stringify(f.protectedFiles()) === JSON.stringify(before));
  verifyRecoveredWorkspace(f);
  Object.assign(task.meta, { workspaceUpgrade: target });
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

it("opens the converted person over HTTP and handles retired login operations as unknown routes", async ({ task }) => {
  const f = await fixture();
  f.start();
  await openConvertedWorkspace(f, true);
  Object.assign(task.meta, { workspaceUpgrade: "direct-open" });
});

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
  f.start();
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

it.each(["profile-pepper", "profile-verifiers.json"])("refuses a surviving %s after conversion", async name => {
  const f = await fixture(), source = historicalSource(f);
  f.start();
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
  f.start();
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
  f.start();
  const once = readFileSync(f.registry);
  f.start();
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
