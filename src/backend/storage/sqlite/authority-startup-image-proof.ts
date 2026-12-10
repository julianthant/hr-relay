import { createHash, webcrypto } from "node:crypto";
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

type ImageDigest = { state: "observed"; digest: string } | { state: "unavailable" };
const STARTUP_IMAGE_LIMIT_BYTES = 256 * 1024 * 1024;
const BACKUP_REWRITTEN_HEADER_FIELDS = [[24, 28], [40, 44], [92, 96]] as const;

function startupCopy(database: DatabaseSync): object | undefined {
  return database.isTransaction ? readonlyAuthorityImage(database)?.copy : undefined;
}

function serializedImage(database: DatabaseSync): ReturnType<DatabaseSync["serialize"]> | undefined {
  const pages = PageCountRowSchema.parse(database.prepare("PRAGMA page_count").get()).page_count;
  const size = z.strictObject({ page_size: z.number().int().positive() }).parse(database.prepare("PRAGMA page_size").get()).page_size;
  if (pages * size > STARTUP_IMAGE_LIMIT_BYTES) return undefined;
  const image = database.serialize();
  for (const [from, to] of BACKUP_REWRITTEN_HEADER_FIELDS) image.fill(0, from, to);
  return image;
}

function observedDigest(copy: object | undefined, digest: string): ImageDigest {
  if (copy !== undefined) startupCopyDigests.set(copy, digest);
  return { state: "observed", digest };
}

export function startupImageDigest(database: DatabaseSync): ImageDigest {
  const copy = startupCopy(database);
  const prior = copy === undefined ? undefined : startupCopyDigests.get(copy);
  if (prior !== undefined) return { state: "observed", digest: prior };
  try {
    const image = serializedImage(database);
    if (image === undefined) return { state: "unavailable" };
    return observedDigest(copy, createHash("sha256").update(image).digest("hex"));
  } catch { return { state: "unavailable" }; }
}

export async function observeStartupImageDigest(database: DatabaseSync): Promise<ImageDigest> {
  const copy = startupCopy(database);
  const prior = copy === undefined ? undefined : startupCopyDigests.get(copy);
  if (prior !== undefined) return { state: "observed", digest: prior };
  try {
    const image = serializedImage(database);
    if (image === undefined) return { state: "unavailable" };
    return observedDigest(copy, Buffer.from(await webcrypto.subtle.digest("SHA-256", image)).toString("hex"));
  } catch { return { state: "unavailable" }; }
}
