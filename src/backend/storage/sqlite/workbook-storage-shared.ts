import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { WorkbookLibraryState } from "../../../models/dashboard/workbook-library.js";
import { EditableWorkbookWireSchema } from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";

/** Stores one workbook once, as canonical JSON addressed by its sha256; returns the digest. */
function storeWorkbook(database: DatabaseSync, value: unknown): string {
  // Absent optionals are dropped as the stored JSON has always dropped them.
  const json = canonicalJsonStringify(JSON.parse(JSON.stringify(EditableWorkbookWireSchema.parse(value)))), digest = sha256Hex(json);
  database.prepare('INSERT INTO workbook_payloads(digest,payload_json) VALUES(?,?) ON CONFLICT(digest) DO NOTHING').run(digest, json);
  return digest;
}
/** A stored row's payload: the record it was written from, with its workbook stored once and named by digest. */
export function payloadJson(database: DatabaseSync, record: Readonly<{ workbook: unknown }>): string {
  const { workbook, ...envelope } = record;
  return JSON.stringify({ ...envelope, workbookDigest: storeWorkbook(database, workbook) });
}

export function versionNames(versions: WorkbookLibraryState['versions']): Set<string> {
  return new Set(versions.map(version => version.name.trim()));
}

export function availableVersionName(name: string, names: ReadonlySet<string>): string {
  const base = name.trim();
  if (!names.has(base)) return name;
  let suffix = 2;
  while (names.has(`${base} (${suffix})`)) suffix++;
  return `${base} (${suffix})`;
}

const RowSchema = z.object({ id: z.string(), version: z.number().int().positive(), created_at: z.string(), saved_at: z.string(), payload_json: z.string() });

export function parseWorkbookRow(value: unknown) {
  return RowSchema.parse(value);
}

export function stored<T>(work: () => T): T {
  try { return work(); } catch (cause) {
    if (cause instanceof WorkbookLibraryError) throw cause;
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause });
  }
}
