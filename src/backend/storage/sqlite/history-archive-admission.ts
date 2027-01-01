import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { privatePathRejects } from "../private-path.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { WORKBOOK_GUARDS_MIGRATION } from "./workbook-migrations.js";
import { timelineEventFromRow } from "./timeline-repository.js";

export const archiveFormat = 3;
export const ArchiveHeaderSchema = z.strictObject({ format: z.literal(archiveFormat), schema_version: z.literal(CURRENT_AUTHORITY_SCHEMA_VERSION),
  installation_id: z.uuid(), profile_id: z.uuid() });
const ArchiveVersion = ArchiveHeaderSchema.extend({ format: z.literal([1, 2, archiveFormat]), schema_version: z.number().int() });

export function historyArchivePath(stateRoot: string): string {
  const directory = join(stateRoot, "files");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isDirectory() || realpathSync(directory) !== directory || privatePathRejects(directory, stat, "group-write"))) {
    throw new Error("isolated-history-directory-unsafe");
  }
  return join(directory, "imported-history.sqlite");
}

export function upgradeArchivedWorkbooks(archive: DatabaseSync): void {
  const retained = archive.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('workbook_payloads','workbook_run_versions')").get();
  if (retained !== undefined) WORKBOOK_GUARDS_MIGRATION.upgradeArchive(archive);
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

function readArchiveTimeline(archive: DatabaseSync): readonly TimelineEventRecord[] {
  const page = archive.prepare(`SELECT rowid AS source_rowid,* FROM timeline_events WHERE rowid > ?
    AND kind NOT IN ('operation-confirmed','debug') ORDER BY rowid LIMIT 500`);
  const events: TimelineEventRecord[] = [];
  let after = 0;
  for (;;) {
    const rows = page.all(after);
    if (rows.length === 0) return events.sort((left, right) => left.cursor - right.cursor);
    for (const { source_rowid, ...raw } of rows) {
      events.push(timelineEventFromRow(raw));
      after = z.number().int().positive().parse(source_rowid);
    }
  }
}

export function readPreviewArchive(path: string, binding: ProfileDatabaseBinding) {
  assertArchiveFile(path);
  const uri = pathToFileURL(path);
  uri.search = "mode=ro&immutable=1";
  using archive = new DatabaseSync(uri, { readOnly: true });
  ArchiveHeaderSchema.parse(readArchiveVersion(archive, binding));
  const { offset } = z.strictObject({ offset: z.number().int().nonnegative() }).parse(
    archive.prepare("SELECT coalesce(max(cursor),0) AS offset FROM run_evidence").get());
  return { offset, events: readArchiveTimeline(archive) };
}
