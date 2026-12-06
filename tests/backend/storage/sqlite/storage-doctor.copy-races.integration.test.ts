import { statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { timeline } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { AuthoritySourceChangedError, createReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { doctorAuthorityStorage, inspectReadinessSnapshot, StorageDoctorObservationChangedError } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import { NOW, UUID_1 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const cleanups: (() => void | Promise<void>)[] = [];
const { fixture } = createCredentialDoctorFixtures(cleanups);
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const context = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };
const SNAPSHOT_DIRECTORY = /relay-readonly-authority-/u;

it.each([
  ["timeline", 2], ["span resolutions", 3], ["final identity", 4],
] as const)("refuses to reuse a fingerprint when the %s scan opens a different image", async (_scan, mismatch) => {
  const f = await fixture();
  const snapshot = createReadonlyAuthoritySnapshot(f.options.authorityPath);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original lookup with the connection under inspection.
  const location = DatabaseSync.prototype.location;
  let reads = 0;
  const probe = vi.spyOn(DatabaseSync.prototype, "location").mockImplementation(function (this: DatabaseSync) {
    reads += 1;
    return reads === mismatch ? join(f.root, "other-image.db") : location.call(this);
  });
  try {
    assert.throws(() => inspectReadinessSnapshot({ path: snapshot.path, busyTimeoutMs: 100 }),
      (error: unknown) => error instanceof StorageDoctorObservationChangedError && error.cause instanceof AuthoritySourceChangedError);
  } finally {
    probe.mockRestore();
    snapshot.dispose();
  }
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

function journalWrite(f: Fixture): void {
  f.database.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator", dedupeFingerprint: randomUUID().replaceAll("-", "").padEnd(64, "e"),
    trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" }, title: "Fixture notice",
    summary: "Concurrent fixture write", links: [{ kind: "run", runId: UUID_1 }], count: 1, lastSeenAt: NOW, version: 1, createdAt: NOW, updatedAt: NOW });
}

function changeSnapshotSource(f: Fixture, applicationId: unknown): void {
  if (applicationId === timeline.applicationId) {
    const path = join(f.options.stateRoot, timeline.file);
    const { atime, mtimeMs } = statSync(path);
    utimesSync(path, atime, new Date(mtimeMs + 1_000));
  } else {
    const live = new DatabaseSync(f.options.authorityPath);
    try { live.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { live.close(); }
  }
}

function checkpointDuringSnapshotRead(f: Fixture, raceAt?: number) {
  const seen = new WeakSet<DatabaseSync>();
  const state = { snapshots: 0, raced: false };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original prepare with the probed connection.
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareDuringRace(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    if (!seen.has(this) && SNAPSHOT_DIRECTORY.test(this.location() ?? "")) {
      seen.add(this);
      state.snapshots += 1;
      if (state.snapshots === raceAt) {
        const id = prepare.apply(this, ["PRAGMA application_id"]).get()?.application_id;
        changeSnapshotSource(f, id);
        state.raced = true;
      }
    }
    return prepare.apply(this, args);
  });
  return state;
}

it("reports a live file change during every doctor snapshot read as a changed observation, never an unhealthy report", async () => {
  const f = await fixture();
  journalWrite(f);
  const census = checkpointDuringSnapshotRead(f);
  const baseline = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
  assert.equal(baseline.authority.state, "healthy");
  assert.equal(baseline.spanAuthority.state, "reconciled");
  vi.restoreAllMocks();
  assert.ok(census.snapshots >= 4, `the doctor reads at least authority, timeline, span and upgrade snapshots (saw ${String(census.snapshots)})`);

  for (let raceAt = 1; raceAt <= census.snapshots; raceAt += 1) {
    journalWrite(f);
    const race = checkpointDuringSnapshotRead(f, raceAt);
    await assert.rejects(doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore),
      (error: unknown) => error instanceof StorageDoctorObservationChangedError, `snapshot read ${String(raceAt)}`);
    assert.equal(race.raced, true);
    vi.restoreAllMocks();
  }
  assert.equal((await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore)).authority.state, "healthy");
});

it("maps a copy race into the preflight observation refusal at the authority.health runner", async () => {
  const f = await fixture();
  journalWrite(f);
  const census = checkpointDuringSnapshotRead(f);
  const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore);
  assert.equal((await runner.run(context)).state, "healthy");
  vi.restoreAllMocks();
  for (let raceAt = 1; raceAt <= census.snapshots; raceAt += 1) {
    journalWrite(f);
    checkpointDuringSnapshotRead(f, raceAt);
    await assert.rejects(runner.run(context), PreflightObservationChangedError, `snapshot read ${String(raceAt)}`);
    vi.restoreAllMocks();
  }
  const healthy = await runner.run(context);
  assert.equal(healthy.state, "healthy");
});
