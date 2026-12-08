import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PageCountRowSchema } from "./authority-connection.js";
import { readonlyAuthorityImage } from "./readonly-authority-snapshot.js";
import { readStartupFile, type StartupFile } from "./startup-file-proof.js";

const startupCopyDigests = new WeakMap<object, string>();
const startupCopySources = new WeakMap<object, StartupFile>();
export function sameStartupFile(left: StartupFile, right: StartupFile): boolean {
  return left.identity === right.identity && left.main === right.main && left.wal === right.wal;
}

export function observeReadonlyStartupFile(database: DatabaseSync, path: string): ReturnType<typeof readStartupFile> {
  const image = readonlyAuthorityImage(database);
  const copy = database.isTransaction && image?.path === path ? image.copy : undefined;
  const prior = copy === undefined ? undefined : startupCopySources.get(copy);
  if (prior !== undefined) return { state: "observed", file: prior };
  const result = readStartupFile(path);
  if (copy !== undefined && result.state === "observed") startupCopySources.set(copy, result.file);
  return result;
}

export function startupImageDigest(database: DatabaseSync): { state: "observed"; digest: string } | { state: "unavailable" } {
  const copy = database.isTransaction ? readonlyAuthorityImage(database)?.copy : undefined;
  const prior = copy === undefined ? undefined : startupCopyDigests.get(copy);
  if (prior !== undefined) return { state: "observed", digest: prior };
  try {
    const pages = PageCountRowSchema.parse(database.prepare("PRAGMA page_count").get()).page_count;
    const size = z.strictObject({ page_size: z.number().int().positive() }).parse(database.prepare("PRAGMA page_size").get()).page_size;
    if (pages * size > 256 * 1024 * 1024) return { state: "unavailable" };
    const digest = createHash("sha256").update(database.serialize()).digest("hex");
    if (copy !== undefined) startupCopyDigests.set(copy, digest);
    return { state: "observed", digest };
  } catch { return { state: "unavailable" }; }
}
