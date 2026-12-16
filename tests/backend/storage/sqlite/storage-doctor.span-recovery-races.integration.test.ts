import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/index.js";
import * as readonlySnapshots from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { COMMAND_FIXTURES } from "../../../support/fixtures/phase1c-command-fixtures.js";
import { NOTIFICATION, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { CLOCK, admissionFor, backupDirectory, createBackup, emitQueuedSpan, fixtureFor, openDatabase, testRoot } from "./storage-recovery-fixtures.js";

describe("fail-closed degraded boot and read-only doctor", () => {
  it("refuses a source commit during read-only snapshot inspection", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    const baseline = AuthorityDatabase.stopped.inspectExistingReadOnly(admissionFor(authorityPath), authorityPath);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original prepare with the connection under inspection.
    const nativePrepare = DatabaseSync.prototype.prepare;
    const observation = fixtureFor(root).machine.copies.verifiedReadOnlyCopy(authorityPath, createHash("sha256").update(readFileSync(authorityPath)).digest("hex"));
    const createSnapshot = readonlySnapshots.createReadonlyAuthoritySnapshot;
    let targetSnapshotPath: string | undefined;
    const snapshotProbe = vi.spyOn(readonlySnapshots, "createReadonlyAuthoritySnapshot").mockImplementation(path => {
      const snapshot = createSnapshot(path);
      if (path === authorityPath && targetSnapshotPath === undefined) targetSnapshotPath = snapshot.path;
      return snapshot;
    });
    let injected = false;
    const probe = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareWithCommit(
      this: DatabaseSync,
      sql: string,
    ) {
      if (!injected && targetSnapshotPath !== undefined && sql.startsWith("SELECT schema_version,authority_generation,updated_at")) {
        const source = nativePrepare.call(this, "PRAGMA database_list").all().find(row => row.name === "main");
        if (source?.file !== targetSnapshotPath) return nativePrepare.call(this, sql);
        injected = true;
        database.authority.notifications.create(NOTIFICATION);
      }
      return nativePrepare.call(this, sql);
    });
    try {
      assert.throws(() => AuthorityDatabase.stopped.inspectExistingReadOnly(observation, authorityPath), /authority-readonly-source-changed/);
      assert.equal(injected, true);
      assert.equal(database.getMeta().authorityGeneration, baseline.authorityGeneration + 1);
    } finally {
      probe.mockRestore(); snapshotProbe.mockRestore(); observation.release();
    }
  });

  it("refuses a symlinked state-root parent before native evidence inspection", async () => {
    const root = await testRoot(); const admission = admissionFor(root);
    const authorityPath = join(root, "state.db"); openDatabase(authorityPath).close();
    const parent = dirname(root); const retained = parent + "-retained";
    renameSync(parent, retained); symlinkSync(retained, parent);
    const evidence = vi.spyOn(AuthorityDatabase.stopped, "inspectExistingReadOnly");
    const bytes = readFileSync(join(retained, root.slice(parent.length + 1), "state.db"));
    try {
      await assert.rejects(doctorAuthorityStorage(admission, {
        stateRootTrustAnchor: dirname(parent), stateRoot: root, authorityPath,
        backupDirectory: backupDirectory(root), busyTimeoutMs: 100,
      }, CLOCK), /directory-integrity: credential path ancestry contains a symbolic link/u);
      assert.equal(evidence.mock.calls.length, 0);
      assert.equal(readFileSync(authorityPath).equals(bytes), true);
    } finally { evidence.mockRestore(); rmSync(parent); renameSync(retained,parent); }
  });

  it("refuses an intermediate state-root component replaced by a symlink while the doctor awaits", async () => {
    const root = await testRoot(); const admission = admissionFor(root);
    const authorityPath = join(root, "state.db"); const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN); emitQueuedSpan(root);
    await createBackup(database, backupDirectory(root)); database.close();
    const parent = dirname(root); const retained = parent + "-retained";
    const pending = doctorAuthorityStorage(admission, {
      stateRootTrustAnchor: dirname(parent), stateRoot: root, authorityPath,
      backupDirectory: backupDirectory(root), busyTimeoutMs: 100,
    }, CLOCK);
    renameSync(parent,retained); symlinkSync(retained,parent);
    try { await assert.rejects(pending,/authority changed while the storage doctor awaited external evidence/); }
    finally { rmSync(parent); renameSync(retained,parent); }
  });

  it("refuses a doctor report assembled across different authority snapshots", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const directory = backupDirectory(root);
    const database = openDatabase(authorityPath);
    database.authority.commands.insert(COMMAND_FIXTURES[0]);
    await createBackup(database, directory);

    const pendingDoctor = doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: directory,
      busyTimeoutMs: 100,
    }, CLOCK);
    database.authority.notifications.create(NOTIFICATION);

    await assert.rejects(
      pendingDoctor,
      /authority changed while the storage doctor awaited external evidence/,
    );
  });

  it("performs one broad authority inspection and one span snapshot per doctor run", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    openDatabase(authorityPath);
    const broadProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectExistingReadOnly");
    const spanProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectSpanRunAuthorityReadOnly");
    const identityProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectAuthorityReadIdentityReadOnly");
    let broadCalls: number;
    let spanCalls: number;
    let identityCalls: number;
    try {
      const report = await doctorAuthorityStorage(admissionFor(root), {
        stateRootTrustAnchor: root,
        stateRoot: root,
        authorityPath,
        backupDirectory: backupDirectory(root),
        busyTimeoutMs: 100,
      }, CLOCK);
      assert.equal(report.authority.state, "healthy");
    } finally {
      broadCalls = broadProbe.mock.calls.length;
      spanCalls = spanProbe.mock.calls.length;
      identityCalls = identityProbe.mock.calls.length;
      broadProbe.mockRestore();
      spanProbe.mockRestore();
      identityProbe.mockRestore();
    }

    assert.equal(broadCalls, 1);
    assert.equal(spanCalls, 1);
    assert.equal(identityCalls, 1);
  });

  it("refuses a transient A-to-B-to-A authority swap during span resolution", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const originalPath = join(root, "backups", "authority-a.sqlite");
    const replacementPath = join(root, "replacement-authority.sqlite");
    const directory = backupDirectory(root);
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root);
    await createBackup(database, directory);
    database.close();
    copyFileSync(authorityPath, originalPath);
    copyFileSync(authorityPath, replacementPath);
    const replacement = new DatabaseSync(replacementPath);
    try {
      replacement.exec("BEGIN");
      replacement.prepare("INSERT INTO notifications(id,actor_id,dedupe_fingerprint,status,seen_count,version,run_id,payload_json,publications_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'[]',?,?)")
        .run(NOTIFICATION.notificationId, NOTIFICATION.actorId, NOTIFICATION.dedupeFingerprint, NOTIFICATION.status,
          NOTIFICATION.count, NOTIFICATION.version, null, JSON.stringify(NOTIFICATION), NOTIFICATION.createdAt, NOTIFICATION.updatedAt);
      replacement.prepare("UPDATE database_states SET authority_generation=authority_generation+1,updated_at=?,search_state='invalid',search_generation=NULL WHERE id=1").run(NOW);
      replacement.exec("COMMIT");
    } finally { replacement.close(); }
    const inspectSpanAuthority = AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly.bind(AuthorityDatabase);
    let restoredOriginal = false;
    const probe = vi.spyOn(AuthorityDatabase.stopped, "inspectSpanRunAuthorityReadOnly").mockImplementation(
      (admission, path, runIds, busyTimeoutMs) => {
        const snapshot = inspectSpanAuthority(admission, path, runIds, busyTimeoutMs);
        if (runIds.length > 0) {
          copyFileSync(originalPath, authorityPath);
          restoredOriginal = true;
        }
        return snapshot;
      },
    );
    try {
      const pendingDoctor = doctorAuthorityStorage(admissionFor(root), {
        stateRootTrustAnchor: root,
        stateRoot: root,
        authorityPath,
        backupDirectory: directory,
        busyTimeoutMs: 100,
      }, CLOCK);
      copyFileSync(replacementPath, authorityPath);

      await assert.rejects(
        pendingDoctor,
        /span authority snapshot does not match the storage doctor's initial authority identity/,
      );
      assert.equal(restoredOriginal, true);
    } finally {
      probe.mockRestore();
    }
  });

  it("refuses when an initially degraded authority changes during external verification", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const healthyPath = join(root, "healthy-authority.sqlite");
    const directory = backupDirectory(root);
    const database = openDatabase(authorityPath);
    database.authority.commands.insert(COMMAND_FIXTURES[0]);
    await createBackup(database, directory);
    database.close();
    copyFileSync(authorityPath, healthyPath);
    writeFileSync(authorityPath, "corrupt authority before doctor");

    const pendingDoctor = doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: directory,
      busyTimeoutMs: 100,
    }, CLOCK);
    copyFileSync(healthyPath, authorityPath);

    await assert.rejects(
      pendingDoctor,
      /authority changed while the storage doctor awaited external evidence/,
    );
  });

  it("preserves a failed final identity read as named transition evidence", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    openDatabase(authorityPath);
    const identityProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectAuthorityReadIdentityReadOnly")
      .mockImplementation(() => {
        throw new Error("injected final authority identity read failure");
      });
    try {
      await assert.rejects(
        doctorAuthorityStorage(admissionFor(root), {
          stateRootTrustAnchor: root,
          stateRoot: root,
          authorityPath,
          backupDirectory: backupDirectory(root),
          busyTimeoutMs: 100,
        }, CLOCK),
        (error: unknown) => {
          if (!(error instanceof Error)) return false;
          assert.match(error.message, /initial=available; final=authority-unavailable/u);
          assert.ok(typeof error.cause === "object" && error.cause !== null);
          const final: unknown = Reflect.get(error.cause, "final");
          assert.ok(typeof final === "object" && final !== null);
          assert.equal(Reflect.get(final, "state"), "unavailable");
          const finalCause: unknown = Reflect.get(final, "cause");
          assert.ok(typeof finalCause === "object" && finalCause !== null);
          assert.equal(Reflect.get(finalCause, "summary"), "injected final authority identity read failure");
          return true;
        },
      );
    } finally {
      identityProbe.mockRestore();
    }
  });

  it("preserves both failed identity reads when degraded evidence changes", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    openDatabase(authorityPath);
    const broadProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectExistingReadOnly")
      .mockImplementation(() => { throw new Error("injected broad authority read failure"); });
    const spanProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectSpanRunAuthorityReadOnly")
      .mockImplementation(() => { throw new Error("injected span authority read failure"); });
    let identityRead = 0;
    const identityProbe = vi.spyOn(AuthorityDatabase.stopped, "inspectAuthorityReadIdentityReadOnly")
      .mockImplementation(() => {
        identityRead += 1;
        throw new Error(identityRead === 1
          ? "injected initial authority identity read failure"
          : "injected final authority identity read failure");
      });
    try {
      await assert.rejects(
        doctorAuthorityStorage(admissionFor(root), {
          stateRootTrustAnchor: root,
          stateRoot: root,
          authorityPath,
          backupDirectory: backupDirectory(root),
          busyTimeoutMs: 100,
        }, CLOCK),
        (error: unknown) => {
          if (!(error instanceof Error)) return false;
          assert.match(error.message, /initial=authority-unavailable; final=authority-unavailable/u);
          assert.ok(typeof error.cause === "object" && error.cause !== null);
          for (const [phase, expected] of [
            ["initial", "injected initial authority identity read failure"],
            ["final", "injected final authority identity read failure"],
          ] as const) {
            const read: unknown = Reflect.get(error.cause, phase);
            assert.ok(typeof read === "object" && read !== null);
            const readCause: unknown = Reflect.get(read, "cause");
            assert.ok(typeof readCause === "object" && readCause !== null);
            assert.equal(Reflect.get(readCause, "summary"), expected);
          }
          return true;
        },
      );
    } finally {
      broadProbe.mockRestore();
      spanProbe.mockRestore();
      identityProbe.mockRestore();
    }
  });
});
