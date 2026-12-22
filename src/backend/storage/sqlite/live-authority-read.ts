import { lstatSync } from "node:fs";
import { readMetaRow } from "./authority-connection.js";
import { openReadOnlyDatabase } from "./readonly-authority-snapshot.js";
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
  try {
    const meta = readMetaRow(database);
    if (liveFileIdentity(path) !== before) throw new Error("live-authority-identity-changed");
    return meta;
  } finally { database.close(); }
}
