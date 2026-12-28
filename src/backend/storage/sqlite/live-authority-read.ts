import { lstatSync } from "node:fs";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { readMetaRow } from "./authority-connection.js";
import { assertLiveProfileDatabaseBinding } from "./profile-local-databases.js";
import { AuthoritySourceChangedError, openReadOnlyDatabase, readonlyAuthorityImage, withReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";

const LIVE_READ_BUSY_TIMEOUT_MS = 5000;

function liveFileIdentity(path: string): string {
  requireDatabaseSourcePath(path);
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined || !stats.isFile() || stats.nlink !== 1n) throw new Error("live-authority-identity-invalid");
  return [stats.dev, stats.ino].join(":");
}

export function readLiveAuthorityMeta(path: string): ReturnType<typeof readMetaRow> {
  const before = liveFileIdentity(path);
  const database = openReadOnlyDatabase(path, LIVE_READ_BUSY_TIMEOUT_MS);
  const failures: unknown[] = [];
  let meta: ReturnType<typeof readMetaRow> | undefined;
  try {
    meta = readMetaRow(database);
    if (liveFileIdentity(path) !== before) throw new Error("live-authority-identity-changed");
  } catch (error) { failures.push(error); }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure([...failures, error], { database }); }
  if (failures.length > 0) throw failures[0];
  if (meta === undefined) throw new Error("live-authority-result-missing");
  return meta;
}

export function readSeededAuthorityMeta(path: string, binding: ProfileDatabaseBinding) {
  return withReadonlyAuthoritySnapshot(path, database => {
    const copy = database.location();
    const image = readonlyAuthorityImage(database);
    if (copy === null || copy === path || image?.path !== path) throw new Error("seeded-authority-copy-required");
    assertLiveProfileDatabaseBinding(copy, binding);
    return {
      meta: readMetaRow(database),
      assertCurrent() {
        requireDatabaseSourcePath(path);
        if (image.currentFiles() !== image.copy.files) throw new AuthoritySourceChangedError();
      },
    };
  }, LIVE_READ_BUSY_TIMEOUT_MS, "reader");
}
