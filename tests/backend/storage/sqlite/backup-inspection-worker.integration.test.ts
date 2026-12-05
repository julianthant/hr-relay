import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";
import { backupThreadIdle, inspectBackupFileOffThread } from "../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { AUTHORITY_APPLICATION_ID, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { execMigrationStatement } from "../../../../src/backend/storage/sqlite/worker-custody-migration.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { NOW, UUID_1, UUID_2 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

it.each(["admission/admission.ts", "sqlite/backup-inspection.ts", "sqlite/backup-service.ts", "sqlite/backup-inspection-worker.ts"])(
  "loads in a fresh process when %s is the first storage module imported", async entry => {
    const url = new URL(`../../../../src/backend/storage/${entry}`, import.meta.url);
    const script = `await import(${JSON.stringify(url.href)}); console.log("loaded");`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", script],
      { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
    assert.equal(stdout.trim(), "loaded");
  },
);

function createSchema41Backup(path: string): void {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const db = new DatabaseSync(path);
  try {
    for (const migration of SQLITE_MIGRATIONS.filter(({ version }) => version <= 41)) {
      for (const statement of migration.statements) execMigrationStatement(db, statement);
    }
    db.exec(`PRAGMA application_id=${String(AUTHORITY_APPLICATION_ID)}; PRAGMA user_version=41`);
    db.prepare("INSERT INTO database_states VALUES(1,41,0,?,NULL,'unbuilt',?,?)").run(NOW, UUID_1, UUID_2);
  } finally { db.close(); }
}

it("inspects a schema-41 copy with its log tables and rejects that copy with an unknown table", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-backup-schema-41-")), path = join(root, "copy.sqlite");
  try {
    createSchema41Backup(path);
    const reply = await inspectBackupFileOffThread(path, 41);
    assert.equal(reply.schemaVersion, 41);
    assert.deepEqual(reply.tables.filter(({ name }) => name === "debug_events" || name === "timeline_events"), [
      { name: "debug_events", classification: "authority" }, { name: "timeline_events", classification: "authority" },
    ]);

    const db = new DatabaseSync(path);
    try { db.exec("CREATE TABLE unknown_log (id INTEGER PRIMARY KEY) STRICT"); }
    finally { db.close(); }
    await assert.rejects(inspectBackupFileOffThread(path, 41), { code: "authority-inspection-integrity-failed" });
  } finally { await backupThreadIdle(); rmSync(root, { recursive: true, force: true }); }
});
