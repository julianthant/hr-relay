import { createBoundProfileCredentialStore } from "../../helpers/synthetic-database-admission.js";
import { historicalAuthorityArchive } from "./historical-authority-archive.js";
import { removeSchema16PersonPreferences } from "./person-preferences-predecessor.js";
import { restoreSchema19RunSettlementFixture, restoreSchema18WorkbookReferenceFixture, removeEmptySchema18WorkbookCatalog, removeEmptySchema17OcrReview, removeSchema15RunPause, removeEmptyExclusiveSessionLeaseFixture } from "./historical-run-schema.js";
import { restorePreReadingArtifactRetention } from "./pre-reading-artifact-retention.js";
import { createNativeBrowserProbe } from "../../../../src/backend/runtime/browser/native-browser.js";
import { restoreEmptyPreMasterWorkbookFixture } from "../../helpers/workbooks/pre-master-schema.js";
import { DatabaseSync } from "node:sqlite";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { SQLITE_MIGRATIONS, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../../../src/backend/storage/source-closure.js";
import type { CredentialDocument } from "../../../../src/backend/storage/configuration/credential-store.js";
import { authenticateDocument } from "../../../../src/backend/storage/configuration/current-credential-document.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { historicalPorts } from "../../helpers/backend/historical-draft.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { composeStoppedControlCredentialInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createCanonicalCredentials, CanonicalCredentialHeadSchema } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { FakeKeyringEntry } from "../../helpers/credential-keychain-fake.js";
import { Entry } from "@napi-rs/keyring";
import { deriveProfileNames, advanceProfileRegistryDocument, ProfileRegistryDocumentSchema, SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { prepareUnenrolledPredecessor, createBoundProfileFixture, boundProfileCredentials } from "../../helpers/admission-fixture.js";

export async function createHistoricalRegisteredProfileFixture(options: { sourceVersion: 8 | 9 | 10 | 11 | 12 | 13 | 14 | 19; workspace?: string; lifetime?: RuntimeLifetimeLock }) {
  assert.equal(Entry, FakeKeyringEntry, "historical fixture requires the actual fake keychain before backend imports");
  const lifetime = options.lifetime ?? await RuntimeLifetimeLock.acquire(0);
  const fixture = await createBoundProfileFixture({ pending: "onboarding", lifetime, ...(options.workspace === undefined ? {} : { workspace: options.workspace }) });
  const binding = fixture.admission.profileBinding;
  const draft = fixture.draft;
  assert.ok(draft?.state === "onboarding");
  const operationPath = join(fixture.machine.stateRoot, "machine", "operations", `${draft.operationId}.json`);
  const signupOperation = SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
  const priorRegistry = fixture.machine.readProfileRegistry();
  const active = await fixture.finish();
  assert.equal(active.state, "active");
  const registry = fixture.machine.readProfileRegistry(), row = registry.profiles.find(profile => profile.profileId === binding.profileId);
  assert.ok(row?.registration.onboardingCompletion);
  assert.equal(row.lifecycle, "ready"); assert.equal(row.credentialState, "saved"); assert.equal(row.duoState, "ready");
  assert.equal(row.registration.operationId, signupOperation.operationId); assert.equal(row.registration.commandId, signupOperation.commandId);
  assert.equal(row.registration.writeId, signupOperation.writeId);
  assert.equal(registry.activeProfileId, binding.profileId); assert.equal(registry.sessionGeneration, priorRegistry.sessionGeneration + 1);
  assert.equal(existsSync(operationPath), false);
  const frame = createCanonicalCredentials(fixture.admission).readRecord("protected"); assert.ok(frame);
  const protectedDocument = authenticateDocument(frame.value), protectedPath = join(fixture.stateRoot, "credentials", "protected.json");
  const protectedBytes = readFileSync(protectedPath);
  assert.ok(protectedDocument.latestRequest?.kind === "apply");
  assert.equal(protectedDocument.latestRequest.request.commandId, signupOperation.commandId);
  assert.equal(protectedDocument.latestRequest.request.writeId, signupOperation.writeId);
  assert.equal(protectedDocument.record.entries.ucpathUserId?.value, "fixture@ucsd.edu");
  assert.equal(protectedDocument.record.entries.ucpathPassword?.value, "disposable-fixture-password");
  assert.equal(row.registration.credentialRevision, protectedDocument.record.revision);
  verifyRegistration(fixture.machine.stateRoot, binding.profileId);
  const storage = composeSelectedProfileStorage({ machineAdmission: fixture.machine, admission: fixture.admission,
    credentials: boundProfileCredentials(fixture.admission), clock: systemClock, hostFacts: { primaryDisplay: null } });
  await storage.account.close(); storage.database.close();
  prepareUnenrolledPredecessor(fixture.machine, binding.profileId);
  await fixture.closeController();
  assertClosedWorkspace(fixture.workspace);
  restoreRegisteredDatabase(fixture, options.sourceVersion, lifetime);
  const databaseBytes = readFileSync(fixture.path);
  assert.deepEqual(readFileSync(protectedPath), protectedBytes);
  const observed = withReadonlyAuthoritySnapshot(fixture.path, native => inspectOpenDatabase(native, options.sourceVersion));
  assert.equal(observed.schemaVersion, options.sourceVersion);
  assert.equal(observed.installationId, binding.installationId); assert.equal(observed.profileId, binding.profileId);
  assert.deepEqual(readFileSync(fixture.path), databaseBytes);
  return { ...fixture, binding, signupOperation, async close() {
    assertClosedWorkspace(fixture.workspace);
    if (options.lifetime === undefined) await lifetime.close();
    await fixture.close();
  } };
}

function restoreRegisteredDatabase(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>,
  sourceVersion: number, lifetime: RuntimeLifetimeLock) {
  const database = new DatabaseSync(fixture.path);
  let failure: { error: unknown } | undefined;
  try {
    database.exec("PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE");
    restoreRegisteredTables(database, sourceVersion);
    database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(sourceVersion);
    database.exec(`PRAGMA user_version=${sourceVersion}; COMMIT`);
    inspectOpenDatabase(database, sourceVersion);
  } catch (error) { failure = { error }; }
  try { database.close(); }
  catch (error) {
    const retained = retainAuthoritySourceClosure(failure === undefined ? [error] : [failure.error, error], { database, admission: fixture });
    lifetime.retainSourceClosure(retained); throw retained;
  }
  if (failure !== undefined) throw failure.error;
}

export const historicalIncompleteProfileFields = Object.freeze({ firstName: "Historical", lastName: "Fixture",
  email: "historical-fixture@ucsd.edu", password: "disposable-historical-fixture" });

export function assertClosedWorkspace(workspace: string): void {
  const result = spawnSync("lsof", ["-nP", "+D", workspace, "-Fn"], { encoding: "utf8" });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, "historical fixture source closure unproved");
  assert.equal(result.stdout, ""); assert.equal(result.stderr, "");
}

function fixtureJson(path: string, value: unknown): void {
  const stage = join(dirname(path), `.${basename(path)}.${randomUUID()}.fixture`);
  writeFileSync(stage, JSON.stringify(value), { mode: 0o600, flag: "wx" }); renameSync(stage, path);
}

export async function convertHistoricalIncompleteProfileFixture(fixture: { workspace: string; lifetime: RuntimeLifetimeLock }): Promise<void> {
  const maintenance = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(fixture.workspace, fixture.lifetime);
  try { await upgradeStoppedMachineControl(maintenance, { plan: false, hostFacts: { primaryDisplay: null } },
    { clock: systemClock, composeInventory: composeStoppedControlCredentialInventory, createProbe: createNativeBrowserProbe }); }
  finally { maintenance.release(); }
}

export function historicalPlaintextProtectedDocument(document: CredentialDocument, schemaVersion: 2 | 3) {
  assert.ok(document.latestRequest?.kind === "apply");
  if (schemaVersion === 2) return { schemaVersion, record: document.record,
    history: [{ request: document.latestRequest.request,
      setValueIds: Object.fromEntries(Object.entries(document.record.entries).map(([name, value]) => [name, value.valueId])) }] };
  const requestReceipt = createHash("sha256").update(canonicalJsonStringify(document.latestRequest.request)).digest("hex");
  return { schemaVersion, record: document.record,
    history: document.history.map(entry => ({ ...entry, receipt: { ...entry.receipt, requestReceipt } })) };
}

async function closedSignup(workspace?: string) {
  const root = workspace ?? realpathSync(mkdtempSync(join(tmpdir(), "incomplete-publication-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const machine = acquireEntrypointAdmission(root, "exclusive", lifetime), processLockRoot = join(root, rebuildRuntimeIsolation.processLockRoot);
  mkdirSync(processLockRoot, { recursive: true, mode: 0o700 });
  const { session } = historicalPorts({ admission: machine, machineRoot: machine.stateRoot, clock: systemClock }, createBoundProfileCredentialStore);
  const fields = { ...historicalIncompleteProfileFields, createdAt: new Date().toISOString() };
  const signup = { firstName: fields.firstName, lastName: fields.lastName, createdAt: fields.createdAt, ucpathUsername: fields.email, ucpathPassword: fields.password };
  const draft = session.signUp(signup);
  if (draft.state !== "onboarding") throw new Error("fixture genuine Details required");
  const stateRoot = machine.stateRoot, profileRoot = join(stateRoot, "profiles", draft.profileId), machineRoot = join(stateRoot, "machine");
  const operationPath = join(machineRoot, "operations", `${draft.operationId}.json`), registryPath = join(machineRoot, "profiles.json"), verifierPath = join(machineRoot, "profile-verifiers.json");
  const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
  const admission = machine.profiles.admitProfile(draft.profileId);
  const owner = createCanonicalCredentials(admission), protectedFrame = owner.readRecord("protected");
  assert.ok(protectedFrame); assert.equal(owner.readRecord("duo"), undefined); assert.equal(owner.readRecord("chatgpt"), undefined);
  const original = authenticateDocument(protectedFrame.value);
  assert.equal(original.record.entries.ucpathUserId?.value, fields.email); assert.equal(original.record.entries.ucpathPassword?.value, fields.password);
  const installationId = machine.locator.installationId, keyPath = join(machineRoot, "credential-keys", `${draft.profileId}.json`);
  const head = CanonicalCredentialHeadSchema.parse(JSON.parse(readFileSync(keyPath, "utf8")));
  assert.equal(head.state, "active"); assert.deepEqual(head.counters, []); assert.deepEqual(head.retired, []);
  assert.equal(Entry, FakeKeyringEntry, "historical fixture requires the actual fake keychain before backend imports");
  const account = `${installationId}:${draft.profileId}`, entry = new FakeKeyringEntry("Relay", account);
  const nativeKey = FakeKeyringEntry.snapshot().find(([storedAccount]) => storedAccount === `Relay:${account}`);
  assert.ok(nativeKey); const secret = nativeKey[1], key = Buffer.from(secret, "base64");
  assert.equal(key.length, 32); assert.equal(createHash("sha256").update(key).digest("hex"), head.key.keyDigest);
  admission.release();
  await session.closeOnboarding();
  session.close();
  machine.release();
  assertClosedWorkspace(root);
  return { root, lifetime, fields, draft, stateRoot, profileRoot, machineRoot, operationPath, registryPath, verifierPath,
    operation, original, installationId, keyPath, head, secret, key, entry, processLockRoot };
}

type Signup = Awaited<ReturnType<typeof closedSignup>>;
type ProfileOptions = NonNullable<Parameters<typeof createHistoricalIncompleteProfileFixture>[0]>;

function incompleteRegistry({ fields, draft, registryPath, operation, original }: Signup, wiped = false) {
  const priorRegistry = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registryPath, "utf8")));
  return advanceProfileRegistryDocument(priorRegistry, { sessionGeneration: priorRegistry.sessionGeneration + 1, activeProfileId: wiped ? null : draft.profileId,
    profiles: [{ profileId: draft.profileId, ...deriveProfileNames(fields.firstName, fields.lastName),
      registration: { operationId: operation.operationId, commandId: operation.commandId, writeId: operation.writeId, credentialRevision: original.record.revision },
      createdAt: operation.createdAt, credentialState: wiped ? "wiped" : "saved", duoState: "not-set-up", lifecycle: "ready" }] });
}

function writePredecessor(signup: Signup, options: ProfileOptions) {
  const { root, draft, profileRoot, machineRoot, operationPath, registryPath, verifierPath,
    operation, original, installationId, keyPath, head, secret, key } = signup;
  const registry = incompleteRegistry(signup, options.wiped);
  const priorFormatRegistry = { ...registry, schemaVersion: 3, profiles: registry.profiles.map(({ timekeeperInitials: _seeded, ...row }) => ({ ...row, lastSignedInAt: row.createdAt })) };
  renameSync(join(machineRoot, "authority-seal-key"), join(machineRoot, "profile-pepper"));
  const verifier = { emailKey: "a".repeat(64), salt: "b".repeat(32), passwordVerifier: "c".repeat(64) };
  fixtureJson(verifierPath, { schemaVersion: 1, profiles: [{ profileId: draft.profileId, ...verifier, consecutiveFailures: 0 }] });
  fixtureJson(registryPath, priorFormatRegistry);
  assert.equal(SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8"))).operationId, operation.operationId);
  unlinkSync(operationPath);
  const keyDocument = options.keyFormat === "inline" ? { schemaVersion: 1, installationId, profileId: draft.profileId, keyId: head.key.keyId, key: secret } : head.key;
  fixtureJson(keyPath, keyDocument);
  const keyBytes = readFileSync(keyPath);
  const protectedPath = join(profileRoot, "credentials", "protected.json");
  if (options.protectedFormat !== undefined) {
    fixtureJson(protectedPath, historicalPlaintextProtectedDocument(original, options.protectedFormat));
  } else {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(canonicalJsonStringify({ domain: "relay:protected-current:v4", schemaVersion: 4, algorithm: "aes-256-gcm",
      installationId, profileId: draft.profileId, keyId: head.key.keyId })));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(canonicalJsonStringify(original))), cipher.final()]);
    fixtureJson(protectedPath, { schemaVersion: 4, algorithm: "aes-256-gcm", installationId, profileId: draft.profileId, keyId: head.key.keyId,
      nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
  }
  unlinkSync(join(profileRoot, "credentials", "chatgpt-account.json"));
  unlinkSync(join(machineRoot, "duo-credentials", `${draft.profileId}.json`));
  rmdirSync(join(machineRoot, "duo-credentials"));
  rmdirSync(join(machineRoot, "credential-operations"));
  const keyStat = statSync(keyPath), controlPath = join(root, ".tracker", "control", "profile-registry.json");
  const control = JSON.parse(readFileSync(controlPath, "utf8")) as Record<string, unknown>;
  fixtureJson(controlPath, { ...control, schemaVersion: 4, digest: createHash("sha256").update(canonicalJsonStringify(priorFormatRegistry)).digest("hex"),
    revision: registry.revision, generation: registry.sessionGeneration, operations: [], completedRestores: [],
    erasures: [{ profileId: draft.profileId, originOperationId: operation.operationId, head: { state: "never-erased", epoch: 0 },
      credentialKey: { keyId: head.key.keyId, binding: { installationId, profileId: draft.profileId },
        file: { device: keyStat.dev, inode: keyStat.ino, digest: createHash("sha256").update(keyBytes).digest("hex") } } }],
    duo: [{ profileId: draft.profileId, state: "never-initialized", revision: 0 }] });
  unlinkSync(join(machineRoot, "browser-roots.json"));
  fixtureJson(join(machineRoot, "profile-registry-version.json"), { schemaVersion: 5 });
}

function incompleteFixture(signup: Signup) {
  const { root, lifetime, draft, stateRoot, profileRoot, machineRoot, operationPath, registryPath, verifierPath,
    operation, installationId, keyPath, entry, processLockRoot } = signup;
  return { workspace: root, lifetime, stateRoot, machineRoot, profileRoot, profileId: draft.profileId, processLockRoot,
    operation: { operationId: operation.operationId, commandId: operation.commandId, writeId: operation.writeId },
    operationPath, registryPath, verifierPath, controlPath: join(root, ".tracker", "control", "profile-registry.json"),
    markerPath: join(machineRoot, "profile-registry-version.json"), keyPath, protectedPath: join(profileRoot, "credentials", "protected.json"),
    databasePath: join(profileRoot, "state.db"), nativeKeyAccount: `${installationId}:${draft.profileId}`,
    async close(): Promise<void> { assertClosedWorkspace(root); await lifetime.close(); entry.deletePassword(); rmSync(root, { recursive: true }); } };
}

export async function createCurrentIncompleteProfileFixture() {
  const signup = await closedSignup(), fixture = incompleteFixture(signup);
  const { installationId, registryPath, operationPath, operation } = signup;
  const registry = incompleteRegistry(signup);
  assert.deepEqual(JSON.parse(readFileSync(fixture.markerPath, "utf8")), { schemaVersion: 11 });
  assert.equal(existsSync(join(fixture.profileRoot, "backups")), false);
  assert.deepEqual(SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8"))), operation);
  fixtureJson(registryPath, registry);
  unlinkSync(operationPath);
  fixtureJson(fixture.controlPath, { schemaVersion: 7, installationId, revision: registry.revision,
    digest: createHash("sha256").update(canonicalJsonStringify(registry)).digest("hex"),
    generation: registry.sessionGeneration, operations: [] });
  return fixture;
}

function assertStoreWitnessAbsent({ root, machineRoot, draft }: Signup): void {
  const name = `stopped-store-${draft.profileId}`, control = join(root, ".tracker", "control");
  for (const path of [join(machineRoot, name + ".json"), join(control, name + ".pin"), join(control, name + ".enrolled")]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `unexpected store enrollment evidence: ${basename(path)}`);
  }
}

export async function createHistoricalIncompleteProfileFixture(options: { workspace?: string; keyFormat?: "metadata" | "inline"; protectedFormat?: 2 | 3; wiped?: true; archivedAuthorityVersion?: 6 | 7 | 8 | typeof CURRENT_AUTHORITY_SCHEMA_VERSION; archivedAuthorityCopy?: "password" | "native-key" } = {}) {
  const signup = await closedSignup(options.workspace), fixture = incompleteFixture(signup);
  const { lifetime, fields, draft, profileRoot, installationId, secret } = signup;
  assertStoreWitnessAbsent(signup);
  writePredecessor(signup, options);
  let archive: ReturnType<typeof historicalAuthorityArchive> | undefined;
  if (options.archivedAuthorityVersion !== undefined) {
    try { archive = historicalAuthorityArchive(profileRoot, { binding: { installationId, profileId: draft.profileId },
      version: options.archivedAuthorityVersion, lifetime, copyValue: options.archivedAuthorityCopy === "password" ? fields.password : options.archivedAuthorityCopy === "native-key" ? secret : undefined }); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) { lifetime.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { lifetime } }); }
      throw error;
    }
  }
  return { ...fixture, archive, keyFormat: options.keyFormat ?? "metadata", schema: { control: 4, marker: 5 } as const,
    assertStoreWitnessAbsent: () => assertStoreWitnessAbsent(signup) };
}

function restoreRegisteredTables(database: DatabaseSync, sourceVersion: number) {
  if (sourceVersion === 19) restoreSchema19RunSettlementFixture(database);
  else restoreSchema18WorkbookReferenceFixture(database);
  if (sourceVersion < 18) removeEmptySchema18WorkbookCatalog(database);
  if (sourceVersion < 14) removeEmptyExclusiveSessionLeaseFixture(database);
  if (sourceVersion < 13) restoreEmptyPreMasterWorkbookFixture(database);
  for (const table of ["assistant_actions", "assistant_chats"]) assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  if (sourceVersion < 10) {
    const editor = SQLITE_MIGRATIONS[0].statements.join("\n").match(/CREATE TABLE explorer_overrides \([\s\S]*?\n\) STRICT;/u)?.[0];
    assert.ok(editor); database.exec(editor);
  }
  if (sourceVersion < 9) database.exec("DROP TABLE assistant_model_preference");
  if (sourceVersion < 17) removeEmptySchema17OcrReview(database);
  if (sourceVersion < 16) removeSchema16PersonPreferences(database);
  if (sourceVersion < 15) removeSchema15RunPause(database);
  if (sourceVersion < 12) restorePreReadingArtifactRetention(database);
}

function verifyRegistration(stateRoot: string, profileId: string) {
  const machineRoot = join(stateRoot, "machine");
  assert.equal(existsSync(join(machineRoot, "profile-verifiers.json")), false);
  assert.ok(ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(join(machineRoot, "profiles.json"), "utf8"))).profiles.some(row => row.profileId === profileId));
}
