import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, vi } from "vitest";
import { readLiveAuthorityMeta } from "../../../../src/backend/storage/sqlite/live-authority-read.js";
import { hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

let root: string, path: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "relay-live-read-"));
  path = join(root, "state.db");
  const fixture = await createBoundProfileFixture();
  try {
    const source = new DatabaseSync(fixture.path, { readOnly: true });
    try { source.prepare("VACUUM INTO ?").run(path); } finally { source.close(); }
  } finally { await fixture.close(); }
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function duringRead(change: () => void) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original method with the connection under inspection.
  const prepare = DatabaseSync.prototype.prepare;
  let changed = false;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (!changed) {
      changed = true;
      change();
    }
    return prepare.call(this, sql);
  });
}

it("reads committed metadata when a checkpoint truncates the WAL during the read", () => {
  const writer = new DatabaseSync(path);
  try {
    writer.exec("PRAGMA journal_mode=WAL; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    const committed = writer.prepare("SELECT authority_generation AS generation FROM database_states WHERE id=1").get()?.generation;
    duringRead(() => { writer.exec("PRAGMA wal_checkpoint(TRUNCATE)"); });
    assert.equal(readLiveAuthorityMeta(path).authority_generation, committed);
  } finally { writer.close(); }
});

it("refuses a database file replaced during the read", () => {
  copyFileSync(path, `${path}.next`);
  duringRead(() => { renameSync(`${path}.next`, path); });
  assert.throws(() => readLiveAuthorityMeta(path), /live-authority-identity-changed/u);
});

it("keeps custody of a connection that will not close", () => {
  const refusal = new Error("synthetic close refusal");
  const close = vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => { throw refusal; });
  assert.throws(() => readLiveAuthorityMeta(path), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(hasUnprovedSourceClosure(error), true);
    assert.deepEqual(error.errors, [refusal]);
    return true;
  });
  const [connection] = close.mock.contexts;
  assert.ok(connection instanceof DatabaseSync);
  close.mockRestore();
  connection.close();
});

it.each([
  { state: "missing", alter: () => { rmSync(path); } },
  { state: "hard-linked", alter: () => { linkSync(path, `${path}.link`); } },
])("refuses a $state database file", ({ alter }) => {
  alter();
  assert.throws(() => readLiveAuthorityMeta(path), /live-authority-identity-invalid/u);
});
