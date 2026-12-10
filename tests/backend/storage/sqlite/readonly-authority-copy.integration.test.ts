import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { backupAuthorityImageSync } from "../../../../src/backend/storage/sqlite/readonly-authority-copy.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sourceDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "owner-image-backup-"));
  directories.push(directory);
  const path = join(directory, "state.db");
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE a(g INTEGER); INSERT INTO a VALUES(1), (2)");
  return { directory, path, database };
}

function rows(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT g FROM a ORDER BY g").all().map(row => row.g); } finally { database.close(); }
}

it("writes the committed owner image to a new private file in one child", () => {
  const { directory, path, database } = sourceDatabase();
  try {
    const destination = join(directory, "image.db");
    const result = backupAuthorityImageSync(path, destination);
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /^\d+$/u);
    assert.deepEqual(rows(destination), [1, 2]);
    if (process.platform !== "win32") assert.equal(statSync(destination).mode & 0o777, 0o600);
  } finally { database.close(); }
});

it("refuses to overwrite an existing destination", () => {
  const { directory, path, database } = sourceDatabase();
  try {
    const destination = join(directory, "image.db");
    assert.equal(backupAuthorityImageSync(path, destination).status, 0);
    const written = readFileSync(destination);
    database.exec("INSERT INTO a VALUES(3)");
    assert.notEqual(backupAuthorityImageSync(path, destination).status, 0);
    assert.deepEqual(readFileSync(destination), written);
  } finally { database.close(); }
});
