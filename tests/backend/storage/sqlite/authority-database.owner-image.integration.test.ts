import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openOwner(migrationOwner: string) {
  const fixture = await createBoundProfileFixture(), { path, admission } = fixture;
  cleanups.push(() => fixture.close());
  const database = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner },
    undefined, undefined, undefined, undefined, boundProfileCredentials(admission));
  cleanups.push(() => { database.close(); });
  const directory = mkdtempSync(join(tmpdir(), "owner-image-"));
  cleanups.push(() => { rmSync(directory, { recursive: true, force: true }); });
  return { path, database, destination: join(directory, "authority.sqlite") };
}

function readImage(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const cookie = database.prepare("PRAGMA schema_version").get()?.schema_version;
    const quick = database.prepare("PRAGMA quick_check(1)").get()?.quick_check;
    return { cookie, quick };
  } finally { database.close(); }
}

it("writes the committed owner image to a new private file with the owner's schema cookie", async () => {
  const { path, database, destination } = await openOwner("owner-image-write");
  const image = database.backup.writeCommittedImage(destination);
  assert.ok(image);
  const written = readImage(destination);
  assert.equal(written.quick, "ok");
  assert.equal(written.cookie, readImage(path).cookie);
  if (process.platform !== "win32") assert.equal(statSync(destination).mode & 0o777, 0o600);
});

it("refuses to write the owner image over an existing destination", async () => {
  const { database, destination } = await openOwner("owner-image-existing");
  assert.ok(database.backup.writeCommittedImage(destination));
  const before = readFileSync(destination);
  assert.throws(() => database.backup.writeCommittedImage(destination), /authority-image-backup-failed/u);
  assert.ok(readFileSync(destination).equals(before));
});
