import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { z } from "zod";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { predecessorSeparationsRerun } from "../../../support/helpers/backend/predecessor-separations-rerun.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { CredentialStore } from "../../../../src/models/config/credential-store.js";
import type { EvidenceSchemaAdmission } from "../../../../src/models/storage/evidence-schema-admission.js";

vi.mock("../../../../src/rules/time/clock.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/rules/time/clock.js")>();
  let elapsedMs = 0;
  return { ...actual, systemClock: { ...actual.systemClock, monotonicMs: () => elapsedMs += 51 } };
});
vi.mock("node:crypto", async importOriginal => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, scryptSync: (...[password, salt, length, options]: Parameters<typeof actual.scryptSync>) => actual.scryptSync(password, salt, length, { ...options, N: 2 ** 10 }) };
});

const CLOCK = manualClock(new Date("2026-08-14T10:00:00.000Z"));
const tables = ["runs", "run_results", "run_checkpoints", "write_intents", "write_attempts", "gate_results", "run_delegations", "commands", "command_audits", "run_receipts", "run_evidence", "delegation_dependencies", "run_failures"] as const;
async function assertConversionRefused(workspace: string, lifetime: RuntimeLifetimeLock) {
  const { acquireEntrypointAdmission } = await import("../../../../src/backend/storage/admission/bootstrap-admission.js");
  const { composeProfileRuntime } = await import("../../../../src/backend/app/composition/profile-runtime.js");
  const machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock: CLOCK, hostFacts: { primaryDisplay: null } });
  try {
    const custodyUnavailable = (error: unknown): boolean => error instanceof Error
      && (("code" in error && error.code === "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE")
        || custodyUnavailable(error.cause) || error instanceof AggregateError && error.errors.some(custodyUnavailable));
    assert.throws(() => runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: CLOCK.now().toISOString() }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "PROFILE_STARTUP_CONVERSION_REFUSED"
        && (process.platform !== "win32" || custodyUnavailable(error.cause)));
  } finally { await runtime.logout.close("shutdown"); machine.release(); }
}
function frozenRows(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])); }
  finally { database.close(); }
}
function conversions(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT payload_json FROM database_upgrades WHERE json_extract(payload_json,'$.evidenceSchemas.id')='profile-name-domain'").all(); }
  finally { database.close(); }
}

async function countFullVerifications(startup: () => Promise<void>): Promise<number> {
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    await startup();
    return sql.mock.calls.filter(([query]) => query === "PRAGMA quick_check(1)").length;
  } finally { sql.mockRestore(); }
}
type PredecessorRerun = Awaited<ReturnType<typeof predecessorSeparationsRerun>>;
type ConvertedReadback = Readonly<{ f: PredecessorRerun; database: AuthorityDatabase; admission: RuntimeAdmission; journal: ReturnType<typeof conversions>; before: ReturnType<typeof frozenRows> }>;
type CertifiedRerun = Readonly<{
  f: PredecessorRerun;
  database: AuthorityDatabase;
  admission: RuntimeAdmission;
  machine: RuntimeAdmission;
  credentials: CredentialStore;
  before: ReturnType<typeof frozenRows>
}>;

async function assertConvertedEvidence({ f, database, admission, journal, before }: ConvertedReadback) {
  const { createReceiptService } = await import("../../../../src/backend/runs/trust/receipt-service.js");
  const { testRunService } = await import("../../../support/fixtures/run-lifecycle-fixtures.js");
  const { createCanonicalCredentials } = await import("../../../../src/backend/storage/configuration/canonical-credential-store.js");
  const { authenticateDocument } = await import("../../../../src/backend/storage/configuration/credential-store.js");
  const { deriveSchemaHash } = await import("../../../../src/models/validation/schema-bound-value.js");
  const { separationsDescriptor: descriptor } = await import("../../../support/helpers/registered-workflows.js");
  const document = createCanonicalCredentials(admission).readRecord("protected"); assert.ok(document);
  assert.equal(authenticateDocument(document.value).retiredLegacy.valueIds.includes(f.valueId), true);
  const service = createReceiptService({ database, runReader: testRunService(database, CLOCK), descriptors: [descriptor] });
  assert.deepEqual(service.ensureReceipt(f.run.envelope.runId), f.receipt);
  const { createOperatorProjection } = await import("../../../../src/backend/app/composition/dashboard/queue.js");
  const { createOperatorRunDetail } = await import("../../../../src/backend/app/composition/dashboard/run-detail.js");
  const { buildRunLogsSection } = await import("../../../../src/backend/runs/queries/run-logs.js");
  const { READABLE_WORKFLOW_MODULES } = await import("../../../../src/backend/app/registries/workflow-registry.js");
  const descriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
  const reader = testRunService(database, CLOCK);
  const projection = createOperatorProjection({ database, reader, descriptors, stateRoot: f.stateRoot, clock: CLOCK,
    appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested-activity"); } } });
  projection.rebuildFromTimeline();
  const detail = createOperatorRunDetail({ database, runReader: reader, projection, stateRoot: f.stateRoot, canonical: { database, reader, descriptors } });
  assert.equal(buildRunLogsSection(detail, f.run.envelope.runId, projection.runFold(f.run.envelope.runId), { authority: f.run }).section, "logs");
  assert.deepEqual(frozenRows(f.path), before);
  const owner = { kind: "run-input" as const, id: f.run.envelope.runId };
  const current = deriveSchemaHash(descriptor.canonicalInput, "output"), old = f.run.input.parsed.schemaHash;
  assert.notEqual(old, current); assert.equal(database.runLifecycle.evidenceSchemaHash(owner, f.run.input, old, current), old);
  assert.throws(() => database.runLifecycle.evidenceSchemaHash(owner, { ...f.run.input, parsed: { ...f.run.input.parsed, protectedBindings: [] } }, old, current), /source-changed/u);
  assert.equal(database.runLifecycle.evidenceSchemaHash(owner, f.run.input, old, "f".repeat(64)), old);
  assert.throws(() => database.runLifecycle.evidenceSchemaHash(owner, f.run.input, "e".repeat(64), current), /source-changed/u);
  const { AuthorityEvidenceSchemaUpgradeRecordSchema } = await import("../../../../src/models/config/authority.js");
  const record = AuthorityEvidenceSchemaUpgradeRecordSchema.parse(JSON.parse(String(journal[0]?.payload_json)));
  assert.throws(() => admission.upgrade.assertEvidenceSchemaConversion({ ...record, evidenceSchemaMac: "0".repeat(64) }), /seal-invalid/u);
  assert.throws(() => admission.upgrade.assertEvidenceSchemaConversion({ ...record, evidenceSchemas: { ...record.evidenceSchemas, profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }), /foreign/u);
  const certified = record.evidenceSchemas;
  if (certified.id !== "profile-name-domain") throw new Error("profile-name-domain-record-required");
  for (const intent of f.writes) {
    if (intent.status !== "committed") throw new Error("fixture-completion-proof-required");
    const certificate: EvidenceSchemaAdmission | undefined = certified.admissions.find(entry => entry.owner.kind === "write-proof" && entry.owner.id === intent.writeIntentId);
    assert.ok(certificate);
    assert.throws(() => database.runLifecycle.evidenceSchemaHash(certificate.owner, { ...intent, bindingProofDigest: "f".repeat(64) }, certificate.sourceSchemaHash, certificate.currentSchemaHash), /source-changed/u);
  }
}

async function assertCertifiedRerun({ f, database, admission, machine, credentials, before }: CertifiedRerun) {
  const { createCredentialSecretSource, readAdmittedProfileIdentity } = await import("../../../../src/backend/runtime/settings/settings-runtime.js");
  const { readRerunValues } = await import("../../../../src/backend/runs/start/rerun-values.js");
  const { createStartPlanService } = await import("../../../../src/backend/runs/commands/start-plan-service.js");
  const { separationsDescriptor: descriptor } = await import("../../../support/helpers/registered-workflows.js");
  const { sequentialIdFactory } = await import("../../../support/fixtures/phase1f-run-fixtures.js");
  const { repeatEvidenceDigest } = await import("../../../../src/models/run/rerun.js");
  const { profileInitials } = await import("../../../../src/models/profiles/profile-identity.js");
  const identity = readAdmittedProfileIdentity(machine, admission), request = { runId: f.run.envelope.runId, expectedVersion: f.run.version };
  const descriptors = { resolve: () => descriptor }, reader = { read: () => ({ state: "present" as const, disposition: "live" as const, run: f.run }) };
  const values = readRerunValues({ database, reader, descriptors }, request);
  assert.equal(values.state, "available"); if (values.state !== "available") throw new Error("converted-rerun-values-refused");
  const write = f.writes.find(intent => intent.status === "committed"); assert.ok(write);
  const digest = repeatEvidenceDigest(write, f.run.input.parsed.protectedBindings);
  assert.ok(values.snapshot.transactions.some(transaction => transaction.evidenceDigest === digest));
  const config = database.authority.runtimeConfig.get(); assert.ok(config);
  const planner = createStartPlanService({ authority: database, authorityRead: database, descriptors, clock: CLOCK,
    ids: sequentialIdFactory("b"), planTtlMs: 600_000, plannedBy: "local-operator", configFingerprint: config.configFingerprint,
    configSnapshotId: config.configSnapshotId, protectedSecrets: createCredentialSecretSource(credentials, () => readAdmittedProfileIdentity(machine, admission)) });
  const source = { ...request, intent: "rerun", selectedStepKeys: descriptor.timeline.map(step => step.key) };
  const warning = planner.previewWarnings({ workflowId: descriptor.id, source });
  assert.ok(warning.rerun.warnings.some(entry => entry.evidenceDigest === digest));
  assert.deepEqual(frozenRows(f.path), before);
  const documentNumber: unknown = Reflect.get(Object(f.run.input.parsed.value), "documentNumber");
  const input = { workflowId: descriptor.id, submissions: [{ documentNumber }],
    dryRun: true, selectedStepKeys: source.selectedStepKeys, rerunSource: source, warningAcknowledgment: warning.rerun.warningDigest };
  const plan = planner.plan(input); assert.equal(plan.refused.length, 0); assert.equal(plan.rerun?.warningDigest, warning.rerun.warningDigest);
  const retained = database.authority.startPlans.get(plan.startPlanId); assert.ok(retained);
  assert.equal(Reflect.get(Object(retained.planned[0]?.input.value), "timekeeperName"), identity.displayName);
  assert.notEqual(identity.displayName, Reflect.get(Object(f.run.input.parsed.value), "timekeeperName"));
  assert.equal(identity.initials, "QZ"); assert.notEqual(profileInitials(identity.displayName), identity.initials);
  assert.equal(Reflect.get(Object(retained.planned[0]?.input.value), "timekeeperInitials"), identity.initials);
  assert.equal(Object.hasOwn(z.record(z.string(), z.unknown()).parse(f.run.input.parsed.value), "timekeeperInitials"), false);
  assert.throws(() => planner.plan({ ...input, submissions: [{ ...input.submissions[0], timekeeperName: "Caller Override" }] }));
  for (const wire of [values, warning, plan]) {
    assert.equal(JSON.stringify(wire).includes("Deterministic Timekeeper"), false);
    assert.equal(JSON.stringify(wire).includes(identity.displayName), false);
  }
  assert.deepEqual(database.authority.runs.get(f.run.envelope.runId), f.run);
  assert.deepEqual(database.authority.writeIntents.listByRun(f.run.envelope.runId), f.writes);
}


for (const interrupted of [false, true]) it(`upgrades real retained predecessor Kuali evidence through startup${interrupted ? " after an interrupted committed conversion" : ""}, preserving every frozen row and a second startup`, async () => {
  const f = await predecessorSeparationsRerun();
  assert.ok(f.writes.some(intent => intent.status === "committed"));
  const { RuntimeLifetimeLock } = await import("../../../../src/backend/storage/admission/lifetime-lock.js");
  const { acquireEntrypointAdmission } = await import("../../../../src/backend/storage/admission/bootstrap-admission.js");
  const { composeProfileRuntime } = await import("../../../../src/backend/app/composition/profile-runtime.js");
  const { initializeRegisteredPersonStores } = await import("../../../../src/backend/app/composition/startup-person-stores.js");
  const { AuthorityDatabase } = await import("../../../../src/backend/storage/sqlite/authority-database.js");
  const { createCredentialStore } = await import("../../../../src/backend/storage/configuration/credential-store.js");
  const before = frozenRows(f.path), protectedPath = join(f.stateRoot, "credentials", "protected.json"), oldCredentials = readFileSync(protectedPath);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  let restoreFault: (() => void) | undefined;
  try {
    const startup = () => initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, CLOCK);
    if (process.platform === "win32") {
      await startup(); await assertConversionRefused(f.workspace, lifetime);
      assert.deepEqual(frozenRows(f.path), before); assert.deepEqual(readFileSync(protectedPath), oldCredentials);
      assert.equal(conversions(f.path).length, 0); return;
    }
    if (interrupted) {
      const convert = AuthorityDatabase.stopped.convertEvidenceSchemas.bind(AuthorityDatabase);
      const fault = vi.spyOn(AuthorityDatabase.stopped, "convertEvidenceSchemas").mockImplementation((...args) => {
        convert(...args); throw new Error("synthetic-interruption-after-closed-evidence-conversion");
      });
      restoreFault = () => fault.mockRestore();
      await startup(); await assertConversionRefused(f.workspace, lifetime); restoreFault(); restoreFault = undefined;
      assert.equal(conversions(f.path).length, 1);
      assert.deepEqual(readFileSync(protectedPath), oldCredentials); assert.deepEqual(frozenRows(f.path), before);
    }
    const checks = await countFullVerifications(startup);
    if (!interrupted) assert.equal(checks, 6);
    assert.equal(conversions(f.path).length, 1); assert.deepEqual(frozenRows(f.path), before);
    const credentials = readFileSync(protectedPath), journal = conversions(f.path), backups = readdirSync(join(f.stateRoot, "backups", "authority")).sort();
    assert.notDeepEqual(credentials, oldCredentials);
    await startup();
    assert.deepEqual(readFileSync(protectedPath), credentials); assert.deepEqual(conversions(f.path), journal);
    assert.deepEqual(readdirSync(join(f.stateRoot, "backups", "authority")).sort(), backups); assert.deepEqual(frozenRows(f.path), before);
    const machine = acquireEntrypointAdmission(f.workspace, "exclusive", lifetime);
    const runtime = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: CLOCK });
    try {
      const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: CLOCK.now().toISOString() });
      assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("converted-evidence-sign-in-refused");
      const admission = machine.profiles.admitProfile(active.profileId);
      const database = AuthorityDatabase.open(admission, { path: f.path, migrationOwner: "converted-evidence-readback", busyTimeoutMs: 250 }, CLOCK,
        undefined, undefined, undefined, createCredentialStore({ admission, stateRoot: admission.stateRoot }));
      try {
        await assertConvertedEvidence({ f, database, admission, journal, before });
      } finally { database.close(); admission.release(); }
    } finally { await runtime.logout.close(); machine.release(); }
  } finally { restoreFault?.(); await lifetime.close(); await f.cleanup(); }
});

it("still refuses a changed conversion backup when the startup receipt proves the evidence plan", async () => {
  if (process.platform === "win32") return;
  const f = await predecessorSeparationsRerun();
  const { RuntimeLifetimeLock } = await import("../../../../src/backend/storage/admission/lifetime-lock.js");
  const { initializeRegisteredPersonStores } = await import("../../../../src/backend/app/composition/startup-person-stores.js");
  const { isStartupProfileHeld } = await import("../../../../src/backend/storage/maintenance/startup-person-stores.js");
  const { profileBrowserClosure } = await import("../../../../src/backend/runtime/browser/profile-browser-closure.js");
  const evidenceScan = "SELECT * FROM run_checkpoints ORDER BY run_id,node_id";
  const start = async () => {
    const lifetime = await RuntimeLifetimeLock.acquire(0), sql = vi.spyOn(DatabaseSync.prototype, "prepare");
    const probe = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
    try {
      await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, CLOCK);
      return { scanned: sql.mock.calls.some(([query]) => query === evidenceScan), held: isStartupProfileHeld(lifetime, f.profileId) };
    } finally { sql.mockRestore(); probe.mockRestore(); await lifetime.close(); }
  };
  try {
    assert.deepEqual(await start(), { scanned: true, held: false });
    assert.equal(conversions(f.path).length, 1);
    assert.deepEqual(await start(), { scanned: true, held: false });
    assert.deepEqual(await start(), { scanned: false, held: false });
    const backups = join(f.stateRoot, "backups", "authority");
    for (const name of readdirSync(backups)) if (name.endsWith(".sqlite.manifest.json")) rmSync(join(backups, name));
    assert.deepEqual(await start(), { scanned: false, held: true });
  } finally { await f.cleanup(); }
});

it("opens certified predecessor Separations Rerun after backed startup and derives fresh admitted identity", async () => {
  const f = await predecessorSeparationsRerun();
  const { RuntimeLifetimeLock } = await import("../../../../src/backend/storage/admission/lifetime-lock.js");
  const { acquireEntrypointAdmission } = await import("../../../../src/backend/storage/admission/bootstrap-admission.js");
  const { composeProfileRuntime } = await import("../../../../src/backend/app/composition/profile-runtime.js");
  const { initializeRegisteredPersonStores } = await import("../../../../src/backend/app/composition/startup-person-stores.js");
  const { AuthorityDatabase } = await import("../../../../src/backend/storage/sqlite/authority-database.js");
  const { createCredentialStore } = await import("../../../../src/backend/storage/configuration/credential-store.js");
  const before = frozenRows(f.path), lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const startup = () => initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, CLOCK);
    if (process.platform === "win32") {
      await startup(); await assertConversionRefused(f.workspace, lifetime);
      assert.deepEqual(frozenRows(f.path), before); assert.equal(conversions(f.path).length, 0); return;
    }
    await startup(); assert.equal(conversions(f.path).length, 1); assert.deepEqual(frozenRows(f.path), before);
    const journal = conversions(f.path), backups = readdirSync(join(f.stateRoot, "backups", "authority")).sort();
    await startup(); assert.deepEqual(conversions(f.path), journal);
    assert.deepEqual(readdirSync(join(f.stateRoot, "backups", "authority")).sort(), backups);
    assert.deepEqual(frozenRows(f.path), before);
    const machine = acquireEntrypointAdmission(f.workspace, "exclusive", lifetime);
    const runtime = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: CLOCK });
    try {
      const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: CLOCK.now().toISOString() });
      assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("converted-rerun-sign-in-refused");
      assert.equal(runtime.storage.session.changeDetails(active.token, { timekeeperInitials: "QZ" }).state, "changed");
      const admission = machine.profiles.admitProfile(active.profileId), credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      const database = AuthorityDatabase.open(admission, { path: f.path, migrationOwner: "certified-rerun-readback", busyTimeoutMs: 250 }, CLOCK,
        undefined, undefined, undefined, credentials);
      try {
        await assertCertifiedRerun({ f, database, admission, machine, credentials, before });
      } finally { database.close(); admission.release(); }
    } finally { await runtime.logout.close(); machine.release(); }
  } finally { await lifetime.close(); await f.cleanup(); }
});
