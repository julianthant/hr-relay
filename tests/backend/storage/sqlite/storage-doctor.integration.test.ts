import { default as assert } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs,{ mkdirSync,mkdtempSync,realpathSync,rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename,dirname,join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { afterAll,afterEach,describe,it,vi } from "vitest";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";

import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileSession } from "../../../../src/backend/profiles/profile-session.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { reconcileStoppedLogout } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { buildStorageDoctor } from "../../../../src/backend/runs/queries/storage.js";

import { appendLocalDebug, importLocalDebugLogViaWriter, readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";

import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { withAuthorityDatabaseReadOnly } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";

import { SpanEventWireSchema } from "../../../../src/models/events/span-wire.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT,NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";

import { createBoundProfileFixture,createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { debugTimelineFixture } from "../../../support/helpers/backend/debug-timeline-fixture.js";
import { AuthorityDatabase as AuthorityDatabase_m2,composeStorageCommand,doctorAuthorityStorage as doctorAuthorityStorage_m2,syntheticStateRoot } from "../../../support/helpers/synthetic-storage-admission.js";



const diagnosticProfiles = createProfileFixtureSet();
afterAll(() => diagnosticProfiles.close());

function growAuthority(path: string, mebibytes: number): void {
  using raw = new DatabaseSync(path);
  raw.exec(`CREATE TABLE fixture_padding (bytes BLOB);
    WITH RECURSIVE sizes(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sizes WHERE n<${String(mebibytes)})
    INSERT INTO fixture_padding SELECT zeroblob(1048576) FROM sizes;
    DROP TABLE fixture_padding; PRAGMA wal_checkpoint(TRUNCATE);`);
  assert.ok(fs.statSync(path).size >= mebibytes * 1024 * 1024);
}

type DiagnosticProfile = Awaited<ReturnType<typeof diagnosticProfiles.create>>;
type DiagnosticMachine = DiagnosticProfile["machine"];
type LogoutOperation = ReturnType<typeof LogoutOperationSchema.parse>;
type StoppedSettlement = ReturnType<DiagnosticMachine["logout"]["forStoppedLogoutSettlement"]>;

function withStoppedSettlement(machine: DiagnosticMachine, operation: LogoutOperation, work: (stopped: StoppedSettlement) => void): void {
  const owner = machine.profiles.admitProfileSettlement(operation.operationId);
  try {
    const restore = machine.machine.beginOfflineMaintenance();
    try {
      const stopped = machine.logout.forStoppedLogoutSettlement(owner, operation, restore);
      try { work(stopped); } finally { stopped.release(); }
    } finally { restore.release(); }
  } finally { owner.release(); }
}

function assertLinkedCopyRefused(stopped: StoppedSettlement): void {
  const open = fs.openSync;
  let linkedDuringOpen = false;
  const openWithLink = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (typeof path === "string" && basename(path) === "authority.sqlite"
      && basename(dirname(path)).startsWith(`relay-readonly-authority-pid${process.pid}-`)) {
      fs.linkSync(path, `${path}.second-link`);
      linkedDuringOpen = true;
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => stopped.logout.capturePendingLogoutSnapshot().dispose(), /inspected copy changed during open/u);
    assert.ok(linkedDuringOpen);
  } finally { openWithLink.mockRestore(); syncBuiltinESMExports(); }
}

function assertSnapshotDigestChecked(stopped: StoppedSettlement, profileId: string): void {
  const { admission, snapshot, dispose } = stopped.logout.capturePendingLogoutSnapshot();
  try {
    const row = withAuthorityDatabaseReadOnly(admission, snapshot.path,
      database => database.prepare("SELECT profile_id FROM database_states WHERE id=1").get());
    assert.equal(row?.profile_id, profileId);
    fs.truncateSync(snapshot.path, 4096);
    assert.throws(() => admission.checks.assertReadOnlyAuthorityDatabase(snapshot.path), /inspected copy digest changed/u);
  } finally { dispose(); }
}

it("captures a stopped logout inspection snapshot above 512 MiB", async () => {
  const f = await diagnosticProfiles.create();
  growAuthority(f.path, 513);
  const now = "2026-10-21T12:00:00.000Z";
  const session = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine,
    activity: { hasUnquiescedWork: () => true },
    prepareLogout(_profileId, owner) {
      const database = AuthorityDatabase.open(owner, { path: f.path, busyTimeoutMs: 250, migrationOwner: "logout-size-fixture" });
      try { return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } }; }
      finally { database.close(); }
    } });
  try {
    const active = session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: now });
    assert.ok(active.state === "active");
    const result = session.logOut(active.token, { at: now });
    assert.ok(result.state === "cancelling" && result.operationId !== undefined);
    const operationPath = join(f.machine.stateRoot, "machine", "operations", `${result.operationId}.json`);
    const operation = LogoutOperationSchema.parse(JSON.parse(fs.readFileSync(operationPath, "utf8")));
    session.close();
    const profileId = active.profileId;
    withStoppedSettlement(f.machine, operation, stopped => {
      assertLinkedCopyRefused(stopped);
      assertSnapshotDigestChecked(stopped, profileId);
    });
  } finally { session.close(); await f.close(); }
});

it("settles logout and signs out with a 513 MiB database", async () => {
  const f = await createBoundProfileFixture();
  const profileId = f.admission.profileBinding.profileId;
  let source: AuthorityDatabase | undefined;
  let completed: { profileId: string; epoch: number } | undefined;
  const session = createProfileSession({ machineRoot: f.machine.stateRoot, admission: f.machine,
    activity: { hasUnquiescedWork: () => false },
    prepareLogout(_profileId, owner) {
      source = AuthorityDatabase.open(owner, { path: f.path, busyTimeoutMs: 250, migrationOwner: "logout-size-completion-fixture" });
      return { source: source.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
    },
    prepareLogoutContinuation(operation) { assert.equal(operation.profileId, profileId); },
    completedLogout: () => completed });
  try {
    growAuthority(f.path, 513);
    const active = session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: "2026-10-21T12:00:00.000Z" });
    assert.equal(active.state, "active");
    const result = session.logOut(active.token, { at: "2026-10-21T12:01:00.000Z" });
    assert.ok(result.state === "cancelling" && result.operationId !== undefined);
    const path = join(f.machine.stateRoot, "machine", "operations", `${result.operationId}.json`);
    const readOperation = () => LogoutOperationSchema.parse(JSON.parse(fs.readFileSync(path, "utf8")));
    const operation = readOperation();
    assert.ok(source);
    const stopped = await source.logout.settlePendingLogout(f.machine, operation, { browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });
    try {
      assert.equal(readOperation().settlement?.phase, "done");
      await stopped.complete();
    } finally { stopped.dispose(); }
    completed = { profileId: active.profileId, epoch: operation.sessionGeneration + 1 };
    assert.equal(fs.existsSync(path), false);
    assert.deepEqual(session.resumeLogout(operation.operationId), { state: "signed-out" });
  } finally { source?.close(); session.close(); await f.close(); }
});

it("publishes profile selection across two full boot-log rotations and imports all retained evidence", async () => {
  const f = await diagnosticProfiles.create();
  try {
    const registry = createProfileRegistry(f.machine), root = f.machine.stateRoot;
    const before = registry.read();
    assert.ok(before.activeProfileId);
    const path = join(root, "logs", "boot.jsonl");
    const original = fs.readFileSync(path, "utf8");
    const padding = "m".repeat(60_000);
    appendLocalDebug({ stateRoot: root, build: "test", now: new Date(NOW),
      event: { category: "boot", phase: "failed", area: "boot-size-fixture", reason: "database-unavailable", message: padding, pinned: false } });
    const template = fs.readFileSync(path, "utf8").slice(original.length);
    const initial = readLocalDebugLog(root);
    assert.strictEqual(initial.state, "present");
    const eventId = initial.records.at(-1)?.eventId;
    assert.ok(eventId);
    const pinned = initial.records.find(record => record.payload.kind === "debug" && record.payload.event.pinned === true);
    assert.ok(pinned);
    const target = 5 * 1024 * 1024 - 128;
    const fill = () => {
      let size = fs.statSync(path).size;
      const lines: string[] = [];
      while (size + template.length <= target) {
        lines.push(template.replaceAll(eventId, randomUUID()));
        size += template.length;
      }
      const tailPadding = target - size - (template.length - padding.length);
      assert.ok(tailPadding >= 0);
      lines.push(template.replaceAll(eventId, randomUUID()).replace(padding, "m".repeat(tailPadding)));
      fs.appendFileSync(path, lines.join(""));
      assert.equal(fs.statSync(path).size, target);
      return lines.length;
    };

    const initialCount = initial.records.length + fill();
    assert.equal(registry.advanceSession(null), before.sessionGeneration + 1);
    assert.equal(registry.read().activeProfileId, null);
    const local = readLocalDebugLog(root);
    assert.strictEqual(local.state, "present");
    assert.equal(local.records.length, initialCount + 2);
    assert.deepEqual(local.records.slice(-2).map(record => record.payload.kind === "debug" && record.payload.event.phase), ["started", "settled"]);
    const { repository, records } = debugTimelineFixture();
    const append: Parameters<typeof importLocalDebugLogViaWriter>[1] = async record => { const receipt = repository.append(record); if (receipt.state === "queued") throw new Error("unexpected queued append"); return receipt.state; };
    await assert.rejects(importLocalDebugLogViaWriter(root, () => Promise.reject(new Error("boot-log-import-verification-failed"))), /boot-log-import-verification-failed/u);
    const total = local.records.length + fill() + 2;
    assert.equal(registry.advanceSession(before.activeProfileId), before.sessionGeneration + 2);
    assert.equal(registry.read().activeProfileId, before.activeProfileId);
    const retained = readLocalDebugLog(root);
    assert.strictEqual(retained.state, "present");
    assert.equal(retained.records.length, total);
    assert.deepEqual(retained.records.slice(0, local.records.length), local.records);
    assert.equal(await importLocalDebugLogViaWriter(root, append), total);
    assert.deepEqual(records.map(record => record.eventId), retained.records.map(record => record.eventId));
    assert.ok(records.some(record => record.eventId === pinned.eventId));
    assert.equal(readLocalDebugLog(root).state, "absent");
  } finally { await f.close(); }
});



{

const cleanups: (() => void | Promise<void>)[] = [];

const _afterEachFixture0 = async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
};

const { fixture, snapshot } = createCredentialDoctorFixtures(cleanups);

describe("storage doctor recovery copy limits", () => {
  afterEach(_afterEachFixture0);

  it("keeps readiness healthy with three preserved copies of a 90 MiB database", async () => {
    const f = await fixture();
    growAuthority(f.options.authorityPath, 90);
    const directory = join(f.root, "backups", "suspects");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (let index = 0; index < 3; index++) {
      fs.copyFileSync(f.options.authorityPath, join(directory, `suspect-20261118000000000-${randomUUID()}.sqlite`));
    }
    const report = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore).run({
      signal: new AbortController().signal, timeoutMs: 20_000, deadlineMonotonicMs: 20_000, redaction: "presence-only",
    });
    assert.equal(report.state, "healthy", report.summary);
  });
});


describe("read-only upgrade phase reporting", () => {
afterEach(_afterEachFixture0);

  it("keeps a corrupt journal explicitly unavailable without exposing its payload or mutating it", async () => {
    const f = await fixture();
    const raw = new DatabaseSync(f.options.authorityPath);
    raw.prepare("INSERT INTO database_upgrades (id, upgrade_id, phase, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("broken", "private-upgrade-identity", "planned", JSON.stringify({ private: "private-journal-payload" }), "2026-09-06T20:00:00.000Z");
    raw.close();
    const before = snapshot(f.root);
    const report = await doctorAuthorityStorage(f.admission,f.options);
    assert.deepEqual(report.authorityUpgrades, { state: "unavailable", cause: {
      code: "authority-unavailable", summary: "authority upgrade journal could not be verified",
    } });
    assert.equal(JSON.stringify(report.authorityUpgrades).includes("private-journal-payload"), false);
    assert.ok(isDeepStrictEqual(snapshot(f.root), before), "corrupt journal inspection changed source inventory or bytes");
  });
});
}

{

const roots: string[] = [];
const clock = manualClock(new Date(NOW));
const _afterEachFixture0 = () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
};

const CASES = [
  ["private-path", "/private/synthetic-home/person-documents"],
  ["secret-marker", "SYNTHETIC_SECRET_NEVER_REAL"],
  ["person-marker", "10999999"],
] as const;

type Boundary = "doctor" | "browser-wire" | "cli-json";
type DoctorPaths = { repoRoot: string; stateRoot: string; authorityPath: string };

function doctorOptionsFor(paths: DoctorPaths) {
  return {
    stateRootTrustAnchor: paths.repoRoot, stateRoot: paths.stateRoot, authorityPath: paths.authorityPath,
    backupDirectory: join(paths.stateRoot, "backups", "authority"), busyTimeoutMs: 500,
  };
}

async function assertNestedRootRefused(boundary: Boundary, repoRoot: string, marker: string): Promise<void> {
  const actualParent = join(repoRoot, "owned");
  mkdirSync(actualParent, { mode: 0o700 });
  fs.symlinkSync(actualParent, join(repoRoot, marker), "dir");
  const stateRoot = join(repoRoot, marker, "state");
  const authorityPath = join(repoRoot, "owned", "state", "state.db");
  mkdirSync(dirname(authorityPath), { recursive: true, mode: 0o700 });
  const doctorOptions = doctorOptionsFor({ repoRoot, stateRoot, authorityPath });
  const expected = boundary === "doctor"
    ? "runtime-admission: fixture overlaps installation witness"
    : "runtime-admission: unsafe synthetic fixture ancestor";
  await assert.rejects(async () => boundary === "doctor"
    ? doctorAuthorityStorage_m2(doctorOptions, clock)
    : buildStorageDoctor({ admission: syntheticStateRoot(doctorOptions.stateRoot), doctorOptions, clock,
      serviceState: () => ({ state: "never-run", reason: "test has no backup service" }) }),
  (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, expected);
    assert.equal(error.message.includes(marker), false);
    return true;
  });
}

function seedRedactionRun(authorityPath: string, event: string) {
  const database = AuthorityDatabase_m2.open({ path: authorityPath, busyTimeoutMs: 500, migrationOwner: "redaction-test" }, { clock });
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  database.authority.runs.enqueue(QUEUED_RUN);
  const e = QUEUED_RUN.envelope;
  const common = { ts: e.enqueuedAt, workflow: e.workflow, runId: e.runId, attempt: e.attempt, traceId: e.traceId };
  const writer = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const queued = {
    ...common, t: "run.queued", kind: "run", spanPath: e.traceId,
    itemId: e.itemId, shape: e.shape, priority: e.priority, dryRun: e.dryRun,
    actorId: "local-operator", title: "Redacted test run",
    descriptorVersion: e.descriptorVersion, contractFingerprint: e.contractFingerprint,
    resolvedInstance: e.resolvedInstance, configFingerprint: e.configFingerprint,
    configSnapshotId: e.configSnapshotId,
  };
  writer.emit(queued);
  if (event === "task") writer.emit({
    ...common, t: "span.ended", kind: "run", spanPath: e.traceId, outcome: "cancelled",
  });
  database.close();
  return { queued, common };
}

function corruptSpanField(authorityPath: string, target: { event: string; field: string; marker: string }): void {
  using raw = new DatabaseSync(authorityPath);
  const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name='run_evidence_immutable'").get();
  assert.equal(typeof trigger?.sql, "string");
  try {
    raw.exec("DROP TRIGGER run_evidence_immutable");
    assert.equal(raw.prepare("UPDATE run_evidence SET payload_json=json_set(payload_json, ?, ?) WHERE json_extract(payload_json,'$.payload.event.t')=?")
      .run(`$.payload.event.${target.field}`, target.marker, target.event === "root" ? "run.queued" : "span.ended").changes, 1);
  } finally { raw.exec(String(trigger?.sql)); }
}

type SeededRun = ReturnType<typeof seedRedactionRun>;

function assertRecordKeyRefused(queued: SeededRun["queued"], invalid: object, marker: string): void {
  assert.equal(SpanEventWireSchema.safeParse({ ...queued, pid: 4242 }).success, true,
    "the control event must satisfy every required field");
  const parsed = SpanEventWireSchema.safeParse(invalid);
  assert.equal(parsed.success, false);
  if (parsed.success) throw new Error("the invalid record key must be refused");
  const [issue] = parsed.error.issues;
  assert.ok(issue?.code === "unrecognized_keys");
  assert.deepEqual(parsed.error.issues.map(({ code, path }) => ({ code, path })), [
    { code: "unrecognized_keys", path: ["resolvedInstance"] },
  ], "the otherwise-valid queued arm must fail only at the nested record");
  assert.deepEqual(issue.keys, [marker], "the issue must identify exactly the rejected record key");
}

function writeInvalidTimelineRecord(authorityPath: string, input: SeededRun & { event: string; marker: string }): void {
  const { event, marker, queued, common } = input;
  const invalid = event === "schema-key"
    ? { ...queued, pid: 4242, resolvedInstance: { [marker]: "test" } }
    : { ...common, pid: 4242, t: "span.ended", kind: "task", spanPath: marker,
      parentSpanPath: QUEUED_RUN.envelope.traceId, outcome: "done", notRunReason: "condition-false" };
  if (event === "schema-key") assertRecordKeyRefused(queued, invalid, marker);
  const raw = new DatabaseSync(authorityPath);
  try {
    const trigger = raw.prepare("SELECT sql FROM sqlite_master WHERE name='run_evidence_immutable'").get();
    assert.equal(typeof trigger?.sql, "string");
    raw.exec("DROP TRIGGER run_evidence_immutable; PRAGMA ignore_check_constraints=ON");
    raw.prepare("UPDATE run_evidence SET payload_json=json_set(payload_json, '$.payload.event', json(?))").run(JSON.stringify(invalid));
    raw.exec(String(trigger?.sql));
  } finally { raw.close(); }
}

function failTimelineRead(marker: string, code: string | undefined): void {
  vi.spyOn(AuthorityDatabase_m2.stopped, "inspectTimelineReadOnly").mockImplementation(() => {
    throw Object.assign(new Error(`${marker} /private/synthetic-home/person-documents 10999999`), { code });
  });
  syncBuiltinESMExports();
}

async function doctorOutput(boundary: Boundary, paths: DoctorPaths): Promise<string> {
  if (boundary === "cli-json") {
    const result = await composeStorageCommand(rebuildRuntimeIsolation, ["doctor", "--json"], clock, paths.repoRoot);
    assert.equal(result.exitCode, 1);
    return result.output;
  }
  const doctorOptions = doctorOptionsFor(paths);
  const report = boundary === "doctor"
    ? await doctorAuthorityStorage_m2(doctorOptions, clock)
    : await buildStorageDoctor({ admission: syntheticStateRoot(doctorOptions.stateRoot), doctorOptions, clock, serviceState: () => ({ state: "never-run", reason: "test has no backup service" }) });
  return JSON.stringify(report);
}

function assertDiagnosisCode(output: string, event: string, rawRead: boolean): void {
  if (rawRead) {
    assert.equal(output.includes("/private/synthetic-home"), false);
    assert.equal(output.includes("10999999"), false);
    assert.equal(output.includes("SYNTHETIC_ERRNO_NEVER_REAL"), false);
    assert.match(output, /span-stream-invalid/u);
  } else if (event === "schema-key" || event === "schema-field") {
    assert.match(output, /span-stream-invalid/u);
    assert.match(output, /timeline-record-invalid/u);
  } else assert.match(output, /span_stream/u);
}

describe.each(["doctor", "browser-wire", "cli-json"] as const)("storage diagnostic redaction at %s", (boundary) => {
afterEach(_afterEachFixture0);

  it.each([...CASES.flatMap(([label, marker]) => [
    { label, marker, event: "root", field: "spanPath" },
    { label, marker, event: "root", field: "parentSpanPath" },
    { label, marker, event: "task", field: "spanPath" },
    { label, marker, event: "task", field: "parentSpanPath" },
  ] as const),
  { label: "raw-read-EIO", marker: "SYNTHETIC_READ_FAILURE", event: "read", field: "span corpus", code: "EIO" },
  { label: "raw-read-hostile-code", marker: "SYNTHETIC_READ_FAILURE", event: "read", field: "span corpus", code: "SYNTHETIC_ERRNO_NEVER_REAL" },
  { label: "schema-key", marker: "/private/SYNTHETIC_SECRET_NEVER_REAL/10999999", event: "schema-key", field: "strict span schema" },
  { label: "schema-field", marker: "SYNTHETIC_SECRET_NEVER_REAL", event: "schema-field", field: "notRunReason" },
  ...(boundary === "cli-json" ? [] : [
    { label: "nested-root", marker: "SYNTHETIC_SECRET_NEVER_REAL_10999999", event: "nested-root", field: "path component 1" },
  ]),
  ])("validates $label from $event / $field or refuses an unadmitted root before a doctor report", async (testCase) => {
    const { marker, event, field } = testCase;
    const profile = event === "nested-root"
      ? await createBoundProfileFixture({ workspace: realpathSync(mkdtempSync(join(tmpdir(), "hrauto-diagnostic-redaction-"))) })
      : await diagnosticProfiles.create();
    const repoRoot = profile.workspace;
    if (event === "nested-root") roots.push(repoRoot);
    if (event === "nested-root") {
      await assertNestedRootRefused(boundary, repoRoot, marker);
      await profile.close();
      return;
    }
    const { stateRoot, path: authorityPath } = profile;
    const { queued, common } = seedRedactionRun(authorityPath, event);
    if (event === "root" || event === "task") corruptSpanField(authorityPath, { event, field, marker });
    if (event === "schema-key" || event === "schema-field") writeInvalidTimelineRecord(authorityPath, { event, marker, queued, common });
    if ("code" in testCase) failTimelineRead(marker, testCase.code);
    const output = await doctorOutput(boundary, { repoRoot, stateRoot, authorityPath });
    assert.equal(output.includes(marker), false, `${boundary} must not echo synthetic sensitive path content`);
    assert.equal(output.includes(field), true, "diagnosis must still name the offending field");
    assertDiagnosisCode(output, event, "code" in testCase);
    await profile.close();
  });
});
}
