import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { privatePathRejects } from "../private-path.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { timelineEventFromRow } from "./timeline-repository.js";

export const archiveFormat = 2;
export const ArchiveHeaderSchema = z.strictObject({ format: z.literal(archiveFormat), schema_version: z.literal(CURRENT_AUTHORITY_SCHEMA_VERSION),
  installation_id: z.uuid(), profile_id: z.uuid() });
const ArchiveVersion = ArchiveHeaderSchema.extend({ format: z.literal([1, archiveFormat]), schema_version: z.number().int() });

export function historyArchivePath(stateRoot: string): string {
  const directory = join(stateRoot, "files");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isDirectory() || realpathSync(directory) !== directory || privatePathRejects(directory, stat, "group-write"))) {
    throw new Error("isolated-history-directory-unsafe");
  }
  return join(directory, "imported-history.sqlite");
}

export function assertArchiveFile(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || privatePathRejects(path, stat, "private")) throw new Error("isolated-history-unsafe");
}

export function readArchiveVersion(archive: DatabaseSync, binding: ProfileDatabaseBinding) {
  const header = ArchiveVersion.parse(archive.prepare("SELECT format,schema_version,installation_id,profile_id FROM history_header").get());
  if (header.installation_id !== binding.installationId || header.profile_id !== binding.profileId) throw new Error("isolated-history-binding-mismatch");
  if (header.schema_version > CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("isolated-history-schema-unsupported");
  return header;
}

/** A seed's history is published before the preview starts, with its archived events still in this file. */
export function readPreviewArchive(path: string, binding: ProfileDatabaseBinding) {
  assertArchiveFile(path);
  const uri = pathToFileURL(path);
  uri.search = "mode=ro&immutable=1";
  using archive = new DatabaseSync(uri, { readOnly: true });
  ArchiveHeaderSchema.parse(readArchiveVersion(archive, binding));
  const { offset } = z.strictObject({ offset: z.number().int().nonnegative() }).parse(
    archive.prepare("SELECT coalesce(max(cursor),0) AS offset FROM run_evidence").get());
  const events = archive.prepare("SELECT * FROM timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor")
    .all().map(timelineEventFromRow);
  return { offset, events };
}
