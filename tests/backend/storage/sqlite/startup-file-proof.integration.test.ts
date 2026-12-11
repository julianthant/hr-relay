import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, openSync, closeSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { afterEach, it } from "vitest";
import { startupImageDigest } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { readStartupFile } from "../../../../src/backend/storage/sqlite/startup-file-proof.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sourceDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "startup-file-proof-"));
  directories.push(directory);
  const path = join(directory, "state.db");
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE a(g INTEGER); INSERT INTO a VALUES(1)");
  database.close();
  return { directory, path };
}

function digests(path: string) {
  const file = readStartupFile(path);
  if (file.state !== "observed") throw new Error(`startup file unavailable: ${path}`);
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const image = startupImageDigest(database);
    if (image.state !== "observed") throw new Error(`startup image unavailable: ${path}`);
    return { identity: file.file.identity, file: file.file.main, image: image.digest };
  } finally { database.close(); }
}

function change(path: string, sql: string) {
  const database = new DatabaseSync(path);
  try { database.exec(sql); } finally { database.close(); }
}

it("matches both digests for an online backup copy of unchanged content at a different identity", async () => {
  const { directory, path } = sourceDatabase();
  const copyPath = join(directory, "copy.db");
  const source = new DatabaseSync(path, { readOnly: true });
  try { await backup(source, copyPath); } finally { source.close(); }
  const original = digests(path), copy = digests(copyPath);
  assert.equal(copy.file, original.file);
  assert.equal(copy.image, original.image);
  assert.notEqual(copy.identity, original.identity);
});

it("matches both digests for the same content last written by a different SQLite library version", () => {
  const { directory, path } = sourceDatabase();
  const olderPath = join(directory, "older.db");
  copyFileSync(path, olderPath);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(3_045_001);
  const descriptor = openSync(olderPath, "r+");
  try { writeSync(descriptor, version, 0, 4, 96); } finally { closeSync(descriptor); }
  const current = digests(path), older = digests(olderPath);
  assert.equal(older.file, current.file);
  assert.equal(older.image, current.image);
});

it.each([
  ["a content write", "INSERT INTO a VALUES(2)"],
  ["a schema change", "CREATE INDEX a_g ON a(g)"],
])("changes both digests after %s", (_name, sql) => {
  const { path } = sourceDatabase();
  const before = digests(path);
  change(path, sql);
  const after = digests(path);
  assert.notEqual(after.file, before.file);
  assert.notEqual(after.image, before.image);
});
