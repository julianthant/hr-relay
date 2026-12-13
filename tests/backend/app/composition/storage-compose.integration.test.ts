import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { takeStoppedProfileBackupFixture } from "../../../support/helpers/storage/backup-fixtures.js";
import { backupLogPaths } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { restoreNewestPersonBackup } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { withStoppedProfileMaintenanceSync, boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_IMPL_FINGERPRINT, WriteFixtureProofSchema, writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { transactionCheckpointProvenance } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { testAdmittedWorker, testRunContinuation } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { DatabaseSync } from "node:sqlite";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { createSettingsAuthorityTestWorld } from "../../../support/helpers/backend/settings-authority-world.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, copyFileSync, existsSync, symlinkSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join_m0 } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { composeStorageCommand as composeStorageCommand_m0 } from "../../../../src/backend/transports/cli/storage-command.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createCredentialSecretSource } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { type RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityDatabaseOptionsSchema } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { requireSecret } from "../../../../src/models/config/secrets.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint, initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { AuthorityDatabase as AuthorityDatabase_m0, composeStorageCommand as syntheticComposeStorageCommand_m1 } from "../../../support/helpers/synthetic-storage-admission.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { nativeOrdinaryRecordFromRow } from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { withAuthorityDatabaseReadOnly } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { timelineEventFromRow } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { checkpointLookupKey } from "../../../../src/models/workflow/checkpoint.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { TransactionOutcomeSchema, WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { ATOMIC_WRITE_COMMIT, CONFIG_SNAPSHOT, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { atomicWriteCheckpoint, releaseSeededWriteOwners, seedAtomicWriteOwner } from "../../../support/helpers/timeline-write-fixture.js";
import { z } from "zod";






{

const { databases, fixture, protectedCommand, failAudit, cleanup } = createSettingsAuthorityTestWorld();


const _afterEachFixture0 = cleanup;

function ordinary(expectedRevision = 1) {
  const patch = { "concurrency.defaultWorkers": { set: 3 } };
  return { family: "settings", type: "apply-settings", commandId: randomUUID(), requestedAt: "2026-09-06T12:00:00.000Z", requestedBy: "local-operator", source: "settings-surface",
    target: { expectedRevision }, payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } };
}



describe("SQLite settings authority", () => {
afterEach(_afterEachFixture0);

  it("after uncertain audit, automatic restore preserves credentials and exact retry repairs the missing audit", async () => {
    const f = await fixture(undefined, true); const revision = f.store.read().revision; const request = protectedCommand(revision); assert.ok(f.admission);
    f.database.close();
    const backup = await takeStoppedProfileBackupFixture(f.admission, f.clock);
    assert.equal(backup.state, "verified");
    const directory = join_m0(f.root, "backups", "authority");
    const name = readdirSync(directory).find((entry) => entry.endsWith(".manifest.json")); assert.ok(name);
    const backupFiles = Object.fromEntries(readdirSync(directory).map((entry) => [entry, readFileSync(join_m0(directory, entry))]));
    const reopened = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "uncertain-audit" }, f.clock, undefined, undefined, undefined, f.store); databases.push(reopened);
    assert.throws(() => f.execute(request, failAudit(reopened)), /credential-audit-uncertain/u);
    const credentialPath = join_m0(f.root, "credentials", "protected.json");
    const credentialBytes = readFileSync(credentialPath);
    assert.equal(f.store.read().revision, revision + 1);
    reopened.close();
    const report = await restoreNewestPersonBackup(f.admission, f.admission.machine.acquireOfflineMaintenance(), f.clock);
    const restore = { exitCode: 0, output: JSON.stringify(report) };
    assert.equal(restore.exitCode, 0, restore.output);
    const renewed = f.renewAfterRestore();
    assert.throws(() => f.admission!.assertLive(), /profile-restore-context-expired|released admission/u);
    assert.deepEqual(readFileSync(credentialPath), credentialBytes);
    const restored = AuthorityDatabase.open(renewed.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "uncertain-restore-retry" }, f.clock, undefined, undefined, undefined, renewed.store); databases.push(restored);
    assert.equal(restored.authority.commands.get(request.commandId), undefined);
    const generation = restored.getMeta().authorityGeneration;
    const foreign = renewed.execute({ ...ordinary(), commandId: request.commandId }, restored);
    assert.equal(foreign.state, "rejected");
    if (foreign.state === "rejected") assert.equal(foreign.code, "command-divergent");
    assert.equal(restored.authority.commands.get(request.commandId), undefined);
    assert.equal(restored.authority.commandAudits.findByCommand(request.commandId), undefined);
    assert.deepEqual(readFileSync(credentialPath), credentialBytes);
    const divergent = structuredClone(request); divergent.payload.entries.sharepointOnboardingRosterUrl.set = "https://roster.example.test/divergent-after-restore";
    assert.equal(renewed.execute(divergent, restored).state, "rejected");
    assert.equal(restored.getMeta().authorityGeneration, generation);
    assert.equal(renewed.execute(request, restored).state, "applied");
    assert.equal(renewed.execute(request, restored).state, "already-applied");
    assert.deepEqual(readFileSync(credentialPath), credentialBytes);
    assert.equal(requireSecret("sharepointOnboardingRosterUrl", createCredentialSecretSource(renewed.store)), "https://roster.example.test/synthetic-private-value");
    const doctor = await composeStorageCommand_m0(rebuildRuntimeIsolation, ["doctor", "--json"], f.clock, { admission: renewed.admission, credentials: renewed.store });
    assert.equal(doctor.exitCode, 0, doctor.output);
    for (const marker of ["synthetic-private-value", "divergent-after-restore"]) {
      assert.equal(doctor.output.includes(marker), false); assert.equal(restore.output.includes(marker), false);
      assert.equal(readFileSync(f.path).includes(Buffer.from(marker)), false);
      for (const bytes of Object.values(backupFiles)) assert.equal(bytes.includes(Buffer.from(marker)), false);
    }
    for (const [entry, bytes] of Object.entries(backupFiles)) assert.deepEqual(readFileSync(join_m0(directory, entry)), bytes);
  });
});
}

{

const admissions = new Map<string, RuntimeAdmission>();
const openedAuthorities: AuthorityDatabase[] = [];
function openAuthority(input: z.input<typeof AuthorityDatabaseOptionsSchema>, clock = CLOCK) {
  const database = AuthorityDatabase_m0.open(input, clock);
  openedAuthorities.push(database);
  return database;
}
function composeStorageCommand(isolation: Parameters<typeof composeStorageCommand_m0>[0], args: readonly string[], clock = CLOCK, repoRoot: string) {
  const admission = admissions.get(repoRoot);
  return admission === undefined ? syntheticComposeStorageCommand_m1(isolation, args, clock, repoRoot) : composeStorageCommand_m0(isolation, args, clock, { admission, credentials: boundProfileCredentials(admission) });
}

function backupFixture(p: Paths, clock = CLOCK) {
  const admission = admissions.get(p.repoRoot); assert.ok(admission);
  return takeStoppedProfileBackupFixture(admission, clock);
}

async function repairAutomatically(p: Paths, clock = CLOCK) {
  const admission = admissions.get(p.repoRoot); assert.ok(admission);
  const report = await restoreNewestPersonBackup(admission, admission.machine.acquireOfflineMaintenance(), clock);
  return { exitCode: 0, output: JSON.stringify(report) };
}

const CLOCK = manualClock(new Date("2026-09-03T12:00:00.000Z"));
const ManifestGenerationSchema = z.object({ authorityGeneration: z.number().int().nonnegative() });
const roots: string[] = [];
const profiles: Awaited<ReturnType<typeof createBoundProfileFixture>>[] = [];

const _afterEachFixture0 = async () => {
  for (const database of openedAuthorities.splice(0)) database.close();
  admissions.clear();
  for (const profile of profiles.splice(0)) await profile.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
};

interface Paths {
  readonly repoRoot: string;
  readonly stateRoot: string;
  readonly authorityPath: string;
  readonly backupDirectory: string;
  readonly renewAfterRestore: () => void;
}

async function paths(mode: "ready" | "pending" | "uninitialized" = "uninitialized"): Promise<Paths> {
  const profile = mode === "uninitialized" ? undefined : await createBoundProfileFixture(mode === "pending" ? { pending: "storage" } : {});
  if (profile !== undefined) profiles.push(profile);
  const repoRoot = profile?.workspace ?? mkdtempSync(join_m0(realpathSync(tmpdir()), "hrauto-storage-backup-"));
  if (profile === undefined) roots.push(repoRoot);
  else admissions.set(repoRoot, profile.admission);
  const stateRoot = profile?.stateRoot ?? join_m0(repoRoot, rebuildRuntimeIsolation.stateRoot);
  writeFileSync(join_m0(repoRoot, "package.json"), JSON.stringify({ name: "backup-command", version: "0.1.0" }));
  return {
    repoRoot,
    stateRoot,
    authorityPath: join_m0(stateRoot, "state.db"),
    backupDirectory: join_m0(stateRoot, "backups", "authority"),
    renewAfterRestore() {
      assert.ok(profile);
      const old = profile.admission;
      const renewed = profile.renewAfterRestore();
      admissions.set(repoRoot, renewed.admission);
      assert.throws(() => old.assertLive(), /profile-restore-context-expired|released admission/u);
    },
  };
}

function authoritySnapshot(p: Paths) {
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, hostConfigFacts({}), CLOCK,
    { stateRoot: p.stateRoot, artifactRoot: join_m0(p.stateRoot, "artifacts") });
  return ConfigSnapshotRecordSchema.parse({ ...CONFIG_SNAPSHOT, config: resolved.config,
    fingerprint: resolved.fingerprint, provenance: resolved.provenance });
}

function queuedRun(p: Paths) {
  const snapshot = authoritySnapshot(p);
  return RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
    configSnapshotId: snapshot.configSnapshotId, configFingerprint: snapshot.fingerprint } });
}

function createAuthority(p: Paths): number {
  assert.ok(admissions.has(p.repoRoot), "authority fixture requires an issued profile");
  const database = openAuthority(
    { path: p.authorityPath, busyTimeoutMs: 250, migrationOwner: "backup-command-test" },
    CLOCK,
  );
  try {
    database.authority.runtimeConfig.initialize(authoritySnapshot(p));
    return database.getMeta().authorityGeneration;
  } finally {
    database.close();
  }
}

describe("automatic storage backup and repair", () => {
afterEach(_afterEachFixture0);

  it("automatic repair refuses a backup that would discard standalone fenced evidence", async () => {
    const p = await paths("ready"); createAuthority(p);
    const backup = await backupFixture(p, CLOCK);
    assert.equal(backup.state, "verified");
    const manifest = readdirSync(p.backupDirectory).find((name) => name.endsWith(".manifest.json")); assert.ok(manifest);
    const database = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "fenced-restore-proof" }, CLOCK);
    const queued = queuedRun(p), e = queued.envelope;
    database.authority.runs.enqueue(queued);
    const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock: CLOCK, pid: 4242 });
    emitter.emit({ t: "run.queued", kind: "run", ts: CLOCK.now().toISOString(), workflow: e.workflow, runId: e.runId, attempt: e.attempt,
      traceId: e.traceId, spanPath: e.traceId, itemId: e.itemId, shape: e.shape, priority: e.priority, dryRun: false,
      actorId: "local-operator", title: "Synthetic missing-authority fixture", descriptorVersion: e.descriptorVersion, contractFingerprint: e.contractFingerprint,
      resolvedInstance: e.resolvedInstance, configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId });
    emitter.emit({ t: "transaction.fenced", ts: CLOCK.now().toISOString(), workflow: e.workflow, runId: e.runId, attempt: e.attempt,
      traceId: e.traceId, spanPath: `${e.traceId}/synthetic-write`, parentSpanPath: e.traceId, node: "synthetic-write", taskId: "ucpath/synthetic-write" });
    assert.equal(database.authority.timelineEvents.page({}).length, 2);
    database.close();
    const before = readFileSync(p.authorityPath);
    await assert.rejects(repairAutomatically(p), /automatic-repair-verified-backup-missing/u);
    assert.deepEqual(readFileSync(p.authorityPath), before);
    assert.equal(existsSync(join_m0(p.repoRoot, ".tracker", "control", "journal.json")), false);
    const retained: string[] = [];
    AuthorityDatabase.stopped.inspectTimelineReadOnly({ admission: admissions.get(p.repoRoot)!, path: p.authorityPath,
      visit: record => retained.push(record.payload.kind === "span" ? record.payload.event.t : record.payload.kind), busyTimeoutMs: 500, includeRecoveryEvidence: true });
    assert.deepEqual(retained, ["run.queued", "transaction.fenced"]);
    const current = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "fenced-source-retained" }, CLOCK);
    try { assert.ok(current.authority.runs.get(e.runId)); } finally { current.close(); }
  });
  it("refuses automatic replacement that would lose an attempt even when run versions agree", async () => {
    const p = await paths("ready"); createAuthority(p);
    const snapshot = authoritySnapshot(p);
    const commit = { ...ATOMIC_WRITE_COMMIT, transaction: { ...ATOMIC_WRITE_COMMIT.transaction, configFingerprint: snapshot.fingerprint } };
    const initial = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "retained-restore-owner" }, CLOCK);
    try {
      seedAtomicWriteOwner(initial, commit, p.authorityPath, { snapshot });
      const run = initial.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId);
      if (run === undefined) throw new Error("missing owner");
      createTimelineEmitter({ repository: initial.authority.timelineEvents, clock: CLOCK }).emit(
        runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Retained restore owner" }));
    } finally { releaseSeededWriteOwners(initial, CLOCK.now().toISOString()); initial.close(); }
    assert.equal((await backupFixture(p, CLOCK)).state, "verified");
    const manifest = readdirSync(p.backupDirectory).find((name) => name.endsWith(".manifest.json")); assert.ok(manifest);
    const newer = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "newer-write" }, CLOCK);
    try {
      const worker = testAdmittedWorker(newer, CLOCK, { path: p.authorityPath, workflow: ATOMIC_WRITE_COMMIT.transaction.workflowId,
        poolIndex: 2, browserSystems: [ATOMIC_WRITE_COMMIT.transaction.system] });
      const claimed = newer.authority.runs.claimNext({ workflow: worker.member.workflow, workerId: worker.workerId,
        now: CLOCK.now().toISOString() });
      assert.equal(claimed.state, "claimed");
      if (claimed.state !== "claimed") throw new Error("restored-write fixture owner could not claim");
      assert.equal(claimed.run.envelope.runId, WRITE_INTENT_ATTEMPTING.runId);
      fenceWriteFixture(newer, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
    }
    finally { releaseSeededWriteOwners(newer, CLOCK.now().toISOString()); newer.close(); }
    const currentAdmission = admissions.get(p.repoRoot); assert.ok(currentAdmission);
    const expected = withAuthorityDatabaseReadOnly(currentAdmission, p.authorityPath, database => {
      const row = database.prepare("SELECT * FROM write_attempts WHERE id=?").get(WRITE_ATTEMPT.writeAttemptId); assert.ok(row);
      return WriteAttemptRecordSchema.parse(nativeOrdinaryRecordFromRow("write_attempts", row));
    });
    assert.equal(expected.outcome.state, "parked");
    const before = readFileSync(p.authorityPath);
    await assert.rejects(repairAutomatically(p), /automatic-repair-verified-backup-missing/u);
    assert.deepEqual(readFileSync(p.authorityPath), before);
    const retained = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "attempt-source-retained" }, CLOCK);
    try {
      assert.deepEqual(retained.authority.writeAttempts.get(WRITE_ATTEMPT.writeAttemptId), expected);
      assert.equal(retained.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId)?.writeIntentId, WRITE_INTENT_ATTEMPTING.writeIntentId);
    } finally { retained.close(); }
    assert.equal(existsSync(join_m0(p.repoRoot, ".tracker", "control", "journal.json")), false);
  });

  it.each(["corrupt", "file-symlink", "directory-symlink", "changed-during-read"] as const)(
    "refuses %s preserved authority evidence without leaking supplied content", async (damage) => {
      const p = await paths("ready"); createAuthority(p);
      const directory = join_m0(p.stateRoot, "backups", "suspects");
      const name = "suspect-20260903120000000-87000000-0000-4000-8000-000000000008.sqlite";
      const source = join_m0(directory, name);
      const privateText = "synthetic-preserved-private-value";
      if (damage === "directory-symlink") { mkdirSync(join_m0(p.stateRoot, "backups"), { recursive: true }); symlinkSync(p.backupDirectory, directory); }
      else {
        mkdirSync(directory, { recursive: true });
        if (damage === "file-symlink") symlinkSync(p.authorityPath, source);
        else if (damage === "corrupt") writeFileSync(source, privateText);
        else copyFileSync(p.authorityPath, source);
      }
      const original = AuthorityDatabase.stopped.inspectPreservedRecoveryEvidenceReadOnly.bind(AuthorityDatabase);
      const spy = vi.spyOn(AuthorityDatabase.stopped, "inspectPreservedRecoveryEvidenceReadOnly").mockImplementation((admission, path, timeout) => {
        const result = original(admission, path, timeout);
        if (damage === "changed-during-read" && path === name) writeFileSync(path, privateText);
        return result;
      });
      try {
        const doctor = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], CLOCK, p.repoRoot);
        assert.equal(doctor.exitCode, 1, doctor.output);
        assert.equal(z.object({ spanAuthority: z.object({ state: z.literal("unavailable") }) }).parse(
          JSON.parse(doctor.output)).spanAuthority.state, "unavailable");
        assert.equal(doctor.output.includes(privateText), false);
      } finally { spy.mockRestore(); }
    });

  it.each(["database count", "file count", "bytes"] as const)("bounds preserved authority %s", async (limit) => {
    const p = await paths("ready"); createAuthority(p);
    const directory = join_m0(p.stateRoot, "backups", "suspects"); mkdirSync(directory, { recursive: true });
    const count = limit === "file count" ? 385 : limit === "database count" ? 129 : 1;
    for (let index = 0; index < count; index++) {
      const name = `suspect-20260903120000000-87000000-0000-4000-8000-${String(index).padStart(12, "0")}.sqlite`;
      const path = join_m0(directory, name);
      writeFileSync(path, "");
      if (limit === "bytes") truncateSync(path, 256 * 1024 * 1024 + 1);
    }
    const doctor = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], CLOCK, p.repoRoot);
    assert.equal(doctor.exitCode, 1, doctor.output);
    const report = z.object({ spanAuthority: z.object({ state: z.literal("unavailable"), cause: z.object({ summary: z.string() }) }) }).parse(JSON.parse(doctor.output));
    assert.equal(report.spanAuthority.cause.summary, `preserved authority ${limit} ${limit === "bytes" ? "exceed" : "exceeds"} the inspection limit`);
  });

  it("accounts a preserved run after explicit deletion without reviving it", async () => {
    const p = await paths("ready"); createAuthority(p);
    const queued = queuedRun(p);
    const initial = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "deleted-preserved-owner" }, CLOCK);
    try {
      initial.authority.runs.enqueue(queued);
      createTimelineEmitter({ repository: initial.authority.timelineEvents, clock: CLOCK }).emit(
        runQueuedSpanEvent({ run: queued, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Deleted restore owner" }));
      new RunRecordService({ database: initial, clock: CLOCK, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("fixture must not enqueue"); } }).transition({ commandId: randomUUID(), runId: queued.envelope.runId, expectedVersion: queued.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: CLOCK.now().toISOString() } });
    } finally { initial.close(); }
    const directory = join_m0(p.stateRoot, "backups", "suspects"); mkdirSync(directory, { recursive: true });
    copyFileSync(p.authorityPath, join_m0(directory, "suspect-20260903120000000-87000000-0000-4000-8000-000000000009.sqlite"));
    const current = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "delete-preserved-owner" }, CLOCK);
    try {
      const service = new RunRecordService({ database: current, clock: CLOCK, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("fixture must not enqueue"); } });
      const run = current.authority.runs.get(queued.envelope.runId); assert.ok(run);
      assert.equal(service.delete({ runId: run.envelope.runId, expectedVersion: run.version, commandId: randomUUID() }).state, "deleted");
    }
    finally { current.close(); }
    const doctor = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], CLOCK, p.repoRoot);
    assert.equal(doctor.exitCode, 0, doctor.output);
    assert.equal(z.object({ spanAuthority: z.object({ state: z.literal("reconciled") }) }).parse(
      JSON.parse(doctor.output)).spanAuthority.state, "reconciled");
  });

  it("ignores all four retired cleanup-only names through plan/apply without importing or removing values", async () => {
    const p = await paths("pending");
    const retired = ["I9_USER_ID", "I9_PASSWORD", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"];
    const values = retired.map((_, index) => `synthetic-retired-private-${String(index)}`);
    const source = retired.map((name, index) => `${name}=${values[index]}`).join("\n") + "\n";
    const environmentFile = join_m0(p.repoRoot, ".env");
    writeFileSync(environmentFile, source, { mode: 0o600 });
    const before = readdirSync(p.repoRoot);
    const plan = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", "--plan", "--json"], CLOCK, p.repoRoot);
    assert.equal(plan.exitCode, 0, plan.output);
    const planned = z.object({ credentials: z.literal("unchanged") }).parse(JSON.parse(plan.output));
    assert.equal(planned.credentials, "unchanged");
    assert.deepEqual(readdirSync(p.repoRoot), before);
    const applied = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", "--json"], CLOCK, p.repoRoot);
    assert.equal(applied.exitCode, 0, applied.output);
    assert.deepEqual(JSON.parse(applied.output), { ...JSON.parse(plan.output), state: "initialized" });
    const admission = admissions.get(p.repoRoot); assert.ok(admission);
    withStoppedProfileMaintenanceSync(admission, stopped => AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: stopped,
      path: p.authorityPath, processLockRoot: join_m0(p.repoRoot, rebuildRuntimeIsolation.processLockRoot), clock: CLOCK }));
    const database = new DatabaseSync(p.authorityPath, { readOnly: true });
    try { assert.deepEqual(database.prepare("SELECT * FROM settings").all(), []); }
    finally { database.close(); }
    assert.equal(existsSync(join_m0(p.stateRoot, "credentials")), false);
    for (const value of values) {
      assert.equal([plan.output, applied.output].some(output => output.includes(value)), false);
      assert.equal(readFileSync(p.authorityPath).includes(Buffer.from(value)), false);
    }
    assert.equal(readFileSync(environmentFile, "utf8"), source);
  });

  it("ignores retired cleanup-only names in a ready profile backup and repeated upgrade", async () => {
    const p = await paths("ready");
    const retired = ["I9_USER_ID", "I9_PASSWORD", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"];
    const values = retired.map((_, index) => `synthetic-retired-private-${String(index)}`);
    const source = retired.map((name, index) => `${name}=${values[index]}`).join("\n") + "\n";
    const environmentFile = join_m0(p.repoRoot, ".env");
    writeFileSync(environmentFile, source, { mode: 0o600 });
    const profile = profiles.find(value => value.workspace === p.repoRoot); assert.ok(profile);
    assert.equal(boundProfileCredentials(profile.admission).read().revision, 2);
    const backup = await backupFixture(p, CLOCK);
    assert.equal(backup.state, "verified");
    for (const value of values) {
      assert.equal(JSON.stringify(backup).includes(value), false);
      assert.equal(readFileSync(p.authorityPath).includes(Buffer.from(value)), false);
      for (const name of readdirSync(p.backupDirectory)) assert.equal(readFileSync(join_m0(p.backupDirectory, name)).includes(Buffer.from(value)), false);
    }
    const settled = readFileSync(p.authorityPath);
    const repeat = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", "--json"], CLOCK, p.repoRoot);
    assert.equal(repeat.exitCode, 0, repeat.output);
    assert.equal(z.object({ state: z.literal("already-upgraded") }).parse(JSON.parse(repeat.output)).state, "already-upgraded");
    assert.deepEqual(readFileSync(p.authorityPath), settled);
    assert.equal(readFileSync(environmentFile, "utf8"), source);
  });

  it("ignores invalid retired migration values without reading or echoing them", async () => {
    const p = await paths("pending"); const source = "HRAUTO_DEFAULT_WORKERS=synthetic-invalid-private-input\n";
    const before = storageTree(p.stateRoot);
    writeFileSync(join_m0(p.repoRoot, ".env"), source, { mode: 0o600 });
    const result = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", "--plan", "--json"], CLOCK, p.repoRoot);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(z.object({state:z.literal("planned"),credentials:z.literal("unchanged")}).parse(JSON.parse(result.output)),{state:"planned",credentials:"unchanged"});
    assert.equal(result.output.includes("synthetic-invalid-private-input"), false);
    assert.equal(existsSync(p.authorityPath), false); assert.deepEqual(storageTree(p.stateRoot), before);
    assert.equal(readFileSync(join_m0(p.repoRoot, ".env"), "utf8"), source);
  });
  it.each(["--force", "--skip-backup", "--allow-mixed"])("refuses unsupported upgrade flag %s before touching the root", async (flag) => {
    const p = await paths(); const before = readdirSync(p.repoRoot);
    const result = await composeStorageCommand(rebuildRuntimeIsolation, ["upgrade", flag], CLOCK, p.repoRoot);
    assert.equal(result.exitCode, 2); assert.ok(result.output.includes(flag)); assert.deepEqual(readdirSync(p.repoRoot), before);
  });
  it("writes exactly one verified backup set at the live generation", async () => {
    const p = await paths("ready");
    const generation = createAuthority(p);
    assert.equal(existsSync(p.backupDirectory), false, "fixture starts without a backup");

    const outcome = await backupFixture(p, CLOCK);
    assert.equal(outcome.state, "verified");

    const entries = readdirSync(p.backupDirectory).sort();
    const manifestName = entries.find((name) => name.endsWith(".manifest.json"));
    const backupName = entries.find((name) => name.endsWith(".sqlite"));
    assert.ok(manifestName !== undefined && backupName !== undefined, entries.join(", "));
    assert.equal(manifestName, `${backupName}.manifest.json`);
    assert.deepEqual(entries, [backupName, manifestName, ...backupLogPaths(backupName)].sort());
    assert.equal(outcome.manifests[0]?.backupFileName, backupName);
    const manifest = ManifestGenerationSchema.parse(
      JSON.parse(readFileSync(join_m0(p.backupDirectory, manifestName), "utf8")),
    );
    assert.equal(manifest.authorityGeneration, generation);
    assert.deepEqual(entries.filter((name) => name.endsWith(".tmp")), []);
  });


  it("lets the doctor exit 0 on a healthy reconciled authority with no backup, reporting it missing", async () => {
    const p = await paths("ready");
    createAuthority(p);
    const doctor = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor"], CLOCK, p.repoRoot);
    assert.equal(doctor.exitCode, 0, doctor.output);
    assert.match(doctor.output, /^authority: healthy/mu);
    assert.match(doctor.output, /^backup: MISSING/mu);

    await backupFixture(p, CLOCK);
    const after = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor"], CLOCK, p.repoRoot);
    assert.equal(after.exitCode, 0, after.output);
    assert.match(after.output, /^backup: current/mu);
  });
  it.each(["missing", "malformed"])("refuses automatic SQL repair before effects with %s current credentials", async (credentialState) => {
    const p = await paths("ready"); createAuthority(p);
    const backup = await backupFixture(p, CLOCK);
    assert.equal(backup.state, "verified");
    const manifest = readdirSync(p.backupDirectory).find((name) => name.endsWith(".manifest.json"));
    assert.ok(manifest);
    const credentialPath = join_m0(p.stateRoot, "credentials", "protected.json");
    const admission = admissions.get(p.repoRoot); assert.ok(admission);
    assert.equal(boundProfileCredentials(admission).read().revision, 2);
    assert.ok(existsSync(credentialPath));
    const profile = profiles.find(value => value.workspace === p.repoRoot); assert.ok(profile);
    const keyPath = join_m0(profile.machine.stateRoot, "machine", "credential-keys", `${admission.profileBinding.profileId}.json`);
    const keyBytes = readFileSync(keyPath);
    rmSync(credentialPath);
    if (credentialState === "malformed") {
      writeFileSync(credentialPath, "synthetic-malformed-credential-canary", { mode: 0o600 });
    }
    const fileBytes = (path: string) => existsSync(path) ? readFileSync(path) : undefined;
    const before = [p.authorityPath, `${p.authorityPath}-wal`, `${p.authorityPath}-shm`,
        join_m0(p.repoRoot, ".tracker/control/profile-registry.json"), credentialPath].map(fileBytes);
    const entries = readdirSync(p.stateRoot).sort();
    const backupBytes = Object.fromEntries(readdirSync(p.backupDirectory).map(name => [name, readFileSync(join_m0(p.backupDirectory, name))]));
    await assert.rejects(repairAutomatically(p));
    assert.deepEqual([p.authorityPath, `${p.authorityPath}-wal`, `${p.authorityPath}-shm`,
      join_m0(p.repoRoot, ".tracker/control/profile-registry.json"), credentialPath].map(fileBytes), before);
    assert.deepEqual(readdirSync(p.stateRoot).sort(), entries);
    assert.equal(existsSync(join_m0(p.repoRoot, ".tracker/control/journal.json")), false);
    assert.equal(existsSync(join_m0(p.stateRoot, "backups", "suspects")), false);
    for (const [name, bytes] of Object.entries(backupBytes)) assert.deepEqual(readFileSync(join_m0(p.backupDirectory, name)), bytes);
    assert.deepEqual(readFileSync(keyPath), keyBytes);
  });
});

it.each([false, true])("restore confirmation evidence survives recovery accounting (backup after commit: %s)", async (backupAfterCommit) => {
const rehearsal = createParkedWriteRoundTripTestWorld();
try {
  const harness = await rehearsal.roundTrip();
  const { profile, clock } = harness;
  const p: Paths = { repoRoot: profile.workspace, stateRoot: profile.stateRoot, authorityPath: profile.path,
    backupDirectory: join_m0(profile.stateRoot, "backups", "authority"), renewAfterRestore() {
      const previous = profile.admission;
      const renewed = profile.renewAfterRestore();
      admissions.set(profile.workspace, renewed.admission);
      assert.throws(() => previous.assertLive(), /profile-restore-context-expired|released admission/u);
    } };
  admissions.set(p.repoRoot, profile.admission);
  writeFileSync(join_m0(p.repoRoot, "package.json"), JSON.stringify({ name: "restored-write-resolution", version: "0.1.0" }));
  await harness.park();
  const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  const intent = rehearsal.parkedIntent(harness.database);
  assert.ok(parked && parked.lifecycle.state === "parked-write");
  assert.ok(intent.status === "parked");
  if (intent.status !== "parked") throw new Error("rehearsal must retain parked write intent");
  const parkedAttempt = WriteAttemptRecordSchema.parse(harness.database.authority.writeAttempts.get(intent.currentAttemptId));
  assert.equal(parkedAttempt.writeAttemptId, intent.currentAttemptId);
  assert.equal(parkedAttempt.runId, parked.envelope.runId);
  assert.equal(parkedAttempt.outcome.state, "parked");
  if (parkedAttempt.outcome.state !== "parked") throw new Error("parked-write-fixture-attempt-required");
  assert.equal(parkedAttempt.outcome.code, "unknown");
  assert.equal(intent.parkedCode, "unknown");
  const proofValue = WriteFixtureProofSchema.parse({ transactionId: "T654321" });
  const node = descriptorRuntimeNodes(writeFixtureDescriptor).find(node => node.id === WRITE_FIXTURE_NODE_ID);
  if (node?.kind !== "transaction") throw new Error("resolution transaction fixture required");
  const confirmedAt = IsoInstantSchema.parse(clock.now().toISOString());
  const { envelope } = parked;
  const instance = envelope.resolvedInstance[intent.system];
  assert.ok(instance !== undefined && intent.bindingProof.kind === "subject-match");
  const completion = node.commit.uses.writeSafety.completion;
  const proof = { schemaHash: deriveSchemaHash(completion.proofSchema, "output"), value: proofValue };
  const outcome = TransactionOutcomeSchema.parse({ disposition: "committed", proofSource: "recovery-probe", proof,
    output: { schemaHash: deriveSchemaHash(node.commit.uses.output, "output"), value: proofValue }, confirmedAt });
  const operation = { writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, runId: envelope.runId,
    traceId: envelope.traceId, workflowId: intent.workflowId, itemId: intent.itemId, attempt: envelope.attempt,
    system: intent.system, idempotencyKey: intent.idempotencyKey, idempotencyKeyDigest: intent.idempotencyKeyDigest,
    bindingProofDigest: intent.bindingProofDigest };
  const commit = {
    writeIntentId: intent.writeIntentId, generation: intent.generation, completionProof: proof, confirmedAt, outcome,
    transaction: { ...operation, proof, proofSource: outcome.proofSource, completionKind: completion.kind,
      subject: { state: "present", value: intent.bindingProof.expected }, operator: LOCAL_OPERATOR_ACTOR_ID,
      instance, configFingerprint: envelope.configFingerprint, dryRun: false, fencedAt: intent.fencedAt, confirmedAt,
      externalOccurredAt: { state: "absent" } },
    committedSpan: { ...operation, kind: "write-committed-span", occurredAt: confirmedAt, outcome },
  };
  const checkpoint = { ...atomicWriteCheckpoint(commit), nodeId: node.id, claimGeneration: parked.claimGeneration,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    implFingerprint: WRITE_FIXTURE_IMPL_FINGERPRINT, provenance: transactionCheckpointProvenance(outcome, confirmedAt) };
  const command = rehearsal.resolutionCommand("recheck-write", { runId: parked.envelope.runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {
  });
  releaseSeededWriteOwners(harness.database, clock.now().toISOString()); harness.database.close();
  const inspect = (path: string) => withAuthorityDatabaseReadOnly(admissions.get(p.repoRoot)!, path, db => {
    const run = runRecordFromRow(db.prepare("SELECT * FROM runs WHERE id=?").get(WRITE_FIXTURE_RUN_ID));
    const attempt = WriteAttemptRecordSchema.parse(nativeOrdinaryRecordFromRow("write_attempts", db.prepare("SELECT * FROM write_attempts WHERE id=?").get(intent.currentAttemptId)));
    const operation = WriteIntentRecordSchema.parse(nativeOrdinaryRecordFromRow("write_intents", db.prepare("SELECT * FROM write_intents WHERE id=?").get(intent.writeIntentId)));
    return { runId: run.envelope.runId, version: run.version, lifecycle: run.lifecycle.state, claimGeneration: run.claimGeneration,
      attempt, attemptId: attempt.writeAttemptId, outcome: attempt.outcome.state, outcomeCode: attempt.outcome.state === "parked" ? attempt.outcome.code : undefined, operationStatus: operation.status,
      checkpoint: db.prepare("SELECT 1 FROM run_checkpoints WHERE id=?").get(checkpointLookupKey(checkpoint.workflowId, checkpoint.itemId, checkpoint.nodeId, checkpoint.attempt, run.claimGeneration)) !== undefined,
      events: db.prepare("SELECT * FROM run_evidence ORDER BY cursor").all().map(timelineEventFromRow).map(record => record.payload.kind === "span" ? record.payload.event.t : record.payload.kind) };
  }, 500);
  const before = inspect(p.authorityPath);
  assert.equal(before.lifecycle, "parked-write"); assert.equal(before.outcome, "parked"); assert.equal(before.outcomeCode, "unknown");
  let backup = await backupFixture(p, clock);
  assert.equal(backup.state, "verified");
  let manifest = readdirSync(p.backupDirectory).find(name => name.endsWith(".manifest.json")); assert.ok(manifest);
  function resolutionKernel(database: AuthorityDatabase) {
    const active = database.authority.runtimeConfig.get(); assert.ok(active);
    const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("resolution must not enqueue a new run"); } });
    const unused = (): never => { throw new Error("unrelated resolution rehearsal operation"); };
    return createCommandKernel({ authority: database, lifecycle, clock, ids: { uuid: randomUUID }, appVersion: "0.1.0",
      configIdentity: { configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId },
      intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
      descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined },
      writeResolution: createWriteResolutionExecutor({ continuation: testRunContinuation(database, clock),
        descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined },
        ids: { uuid: randomUUID }  }),
      workerRuntime: { pool: unusedWorkerPool(unused) } });
  }
  const newer = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "known-present-resolution" }, clock);
  try {
    const service = new RunRecordService({ database: newer, clock, ids: { uuid: randomUUID }, publishQueued: () => { throw new Error("test must not enqueue"); } });
    const generation = newer.getMeta().authorityGeneration;
    assert.deepEqual(service.retry({ commandId: randomUUID(), runId: before.runId, expectedVersion: before.version,
      runtimeConfig: selectRunRuntime(newer.authority) }, writeFixtureDescriptor), { state: "refused", refusal: { reason: "invalid-state" } });
    assert.equal(newer.getMeta().authorityGeneration, generation);
    assert.throws(() => newer.writes.commitWriteAttempt(commit, checkpoint));
    assert.deepEqual(inspect(p.authorityPath), before);
    assert.equal(newer.getMeta().authorityGeneration, generation);
    const worker = testAdmittedWorker(newer, clock, { path: p.authorityPath, workflow: writeFixtureDescriptor.id, poolIndex: 2, browserSystems: [] });
    assert.equal(newer.authority.runs.claimNext({ workflow: writeFixtureDescriptor.id, workerId: worker.workerId,
      now: clock.now().toISOString() }).state, "idle");
    assert.deepEqual(inspect(p.authorityPath), before);
    assert.equal(resolutionKernel(newer).execute(command).state, "applied");
    const claimed = newer.authority.runs.claimNext({ workflow: writeFixtureDescriptor.id, workerId: worker.workerId,
      now: clock.now().toISOString() });
    assert.equal(claimed.state, "claimed"); if (claimed.state !== "claimed") throw new Error("recheck claim required");
    const recheckClaim = { workerId: worker.workerId, claimGeneration: claimed.run.claimGeneration };
    const validating = newer.authority.runs.transition({ runId: before.runId, expectedVersion: claimed.run.version,
      claim: recheckClaim, lifecycle: { ...claimed.run.lifecycle, state: "validating" }, now: clock.now().toISOString() });
    assert.equal(validating.state, "applied"); if (validating.state !== "applied") throw new Error("recheck validation required");
    const running = newer.authority.runs.transition({ runId: before.runId, expectedVersion: validating.run.version,
      claim: recheckClaim, lifecycle: { ...validating.run.lifecycle, state: "running", currentNodeId: node.id }, now: clock.now().toISOString() });
    assert.equal(running.state, "applied"); if (running.state !== "applied") throw new Error("recheck execution required");
    const requested = newer.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(requested?.status === "parked" && requested.recheck !== undefined);
    const recheck = requested.recheck;
    newer.withAuthorityTransaction(() => {
      newer.writes.commitRecheckedParkedWrite({ commit, checkpoint: { ...checkpoint, claimGeneration: running.run.claimGeneration }, claim: recheckClaim,
        expectedIntentVersion: requested.version, resolution: { commandId: command.commandId, auditId: recheck.auditId,
          expectedRunVersion: before.version, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
          generation: intent.generation, bindingProofDigest: intent.bindingProofDigest, idempotencyKeyDigest: intent.idempotencyKeyDigest,
          runId: before.runId, runAttempt: intent.runAttempt, decision: "present", resolvedAt: clock.now().toISOString() } });
      newer.authority.runs.transition({ runId: before.runId, expectedVersion: running.run.version, claim: recheckClaim,
        lifecycle: { state: "queued" }, now: clock.now().toISOString() });
    });
  } finally { releaseSeededWriteOwners(newer, clock.now().toISOString()); newer.close(); }
  const committed = inspect(p.authorityPath);
  assert.equal(committed.version, before.version + 5); assert.equal(committed.attemptId, before.attemptId);
  assert.equal(committed.operationStatus, "committed");
  assert.deepEqual(committed.attempt, parkedAttempt);
  assert.equal(committed.outcome, before.outcome); assert.equal(committed.outcomeCode, "unknown");
  assert.equal(committed.checkpoint, true);
  if (backupAfterCommit) {
    backup = await backupFixture(p, clock);
    assert.equal(backup.state, "verified");
    manifest = readdirSync(p.backupDirectory).filter(name => name.endsWith(".manifest.json")).sort().at(-1); assert.ok(manifest);
  }
  if (!backupAfterCommit) {
    const bytes = readFileSync(p.authorityPath);
    await assert.rejects(repairAutomatically(p, clock), /automatic-repair-verified-backup-missing/u);
    assert.deepEqual(readFileSync(p.authorityPath), bytes); assert.deepEqual(inspect(p.authorityPath), committed);
    return;
  }
  const restore = await repairAutomatically(p, clock);
  assert.equal(restore.exitCode, 0, restore.output); p.renewAfterRestore();
  const restoredReport = z.object({ suspectFileName: z.string() }).parse(JSON.parse(restore.output));
  const doctor = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], clock, p.repoRoot);
  const current = inspect(p.authorityPath), preserved = inspect(join_m0(p.stateRoot, "backups", "suspects", restoredReport.suspectFileName));
  assert.deepEqual(current, committed); assert.deepEqual(preserved, committed);
  assert.equal(doctor.exitCode, 0, doctor.output);
  const healthy = openAuthority({ path: p.authorityPath, busyTimeoutMs: 500, migrationOwner: "restored-resolution-replay" }, clock);
  try {
    const generation = healthy.getMeta().authorityGeneration;
    assert.equal(resolutionKernel(healthy).execute(command).state, "already-applied");
    assert.equal(healthy.getMeta().authorityGeneration, generation);
  } finally { healthy.close(); }
  const accounted = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], clock, p.repoRoot);
  assert.equal(accounted.exitCode, 0, accounted.output);
  assert.deepEqual(inspect(p.authorityPath), committed);
} finally {
  await _afterEachFixture0();
  await rehearsal.cleanup();
}
});
}
