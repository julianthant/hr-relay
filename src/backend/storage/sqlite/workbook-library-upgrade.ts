import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PredecessorWorkbookStateSchema } from "../../../models/dashboard/workbook-library.js";
import { historicalWorkbookSelection } from "../../../models/dashboard/workbooks-historical.js";
import { decodeEditableWorkbook, EditableWorkbookWireSchema, parseCurrentRunWorkbookReference, parseRunWorkbookReference, WorkbookReferenceWriteAuthoritySchema, type WorkbookOperation } from "../../../models/dashboard/workbooks.js";
import { RunStateSchema } from "../../../models/run/record.js";
import { SchemaBoundCanonicalValueSchema } from "../../../models/validation/schema-bound-value.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";

const WorkbookDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export const RunWorkbookVersionSchema = z.strictObject({ libraryId: z.string().min(1), versionId: z.string().min(1),
  workbookDigest: WorkbookDigestSchema, contentRevision: z.number().int().positive().nullable() });
const runWorkbookVersionId = (libraryId: string, versionId: string) => JSON.stringify([libraryId, versionId]);

const ActiveReferenceRow = z.strictObject({ id: RunIdSchema, state: RunStateSchema.exclude(["terminal"]), bound: z.string() });
const DigestEnvelope = z.looseObject({ workbookDigest: WorkbookDigestSchema });
const SnapshotRow = z.strictObject({ workbook_id: z.string(), payload_json: z.string() });
const StateRow = z.strictObject({ payload_json: z.string() });
const LibraryRow = z.strictObject({ version: z.number().int().positive(), payload_json: z.string() });

function retainedVersion(database: DatabaseSync, libraryId: string, versionId: string) {
  const state = StateRow.safeParse(database.prepare("SELECT payload_json FROM workbook_library_state WHERE id=?").get(libraryId));
  const parsed = state.success ? PredecessorWorkbookStateSchema.safeParse(JSON.parse(state.data.payload_json)) : undefined;
  const version = parsed?.success === true ? parsed.data.versions.find(candidate => candidate.id === versionId) : undefined;
  if (parsed?.success !== true || version === undefined) return undefined;
  const row = SnapshotRow.safeParse(database.prepare("SELECT workbook_id,payload_json FROM workbook_library_snapshots WHERE id=?").get(version.snapshotId));
  const digest = row.success && row.data.workbook_id === libraryId
    ? DigestEnvelope.safeParse(JSON.parse(row.data.payload_json)) : undefined;
  if (digest?.success !== true) return undefined;
  return { libraryId, versionId, workbookDigest: digest.data.workbookDigest, selected: parsed.data.selectedVersionId === versionId };
}

export function collectRunWorkbookVersions(database: DatabaseSync) {
  const rows = database.prepare(`SELECT runs.id,runs.state,reference.value AS bound
    FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference WHERE runs.state<>'terminal'`).iterate();
  const retained = new Map<string, NonNullable<ReturnType<typeof retainedVersion>>>(), blockers = new Set<string>();
  for (const row of rows) {
    const { id, state, bound } = ActiveReferenceRow.parse(row);
    const reference = SchemaBoundCanonicalValueSchema.parse(JSON.parse(bound));
    if (parseCurrentRunWorkbookReference(reference) !== undefined) continue;
    const versionId = historicalWorkbookSelection(reference), { libraryId } = parseRunWorkbookReference(reference).snapshot;
    const version = versionId === undefined ? undefined
      : retained.get(runWorkbookVersionId(libraryId, versionId)) ?? retainedVersion(database, libraryId, versionId);
    if (version === undefined) blockers.add(`${id} (${state})`);
    else retained.set(runWorkbookVersionId(version.libraryId, version.versionId), version);
  }
  if (blockers.size > 0) {
    throw new Error(`workbook-no-versions-historical-reference-unresolvable: ${[...blockers].sort().join(", ")}. The workbook version these runs started with is missing.`);
  }
  return () => insertRunWorkbookVersions(database, [...retained.entries()]);
}

function insertRunWorkbookVersions(database: DatabaseSync, versions: readonly [string, NonNullable<ReturnType<typeof retainedVersion>>][]) {
  const insert = database.prepare("INSERT INTO workbook_run_versions(id,payload_json) VALUES (?,?)");
  for (const [id, { selected, ...version }] of versions) {
    const library = LibraryRow.parse(database.prepare("SELECT version,payload_json FROM workbook_library WHERE id=?").get(version.libraryId));
    const currentDigest = z.looseObject({ workbookDigest: WorkbookDigestSchema }).parse(JSON.parse(library.payload_json)).workbookDigest;
    const contentRevision = selected && sameSheets(database, currentDigest, version.workbookDigest) ? library.version : null;
    insert.run(id, canonicalJsonStringify(RunWorkbookVersionSchema.parse({ ...version, contentRevision })));
  }
}

function sameSheets(database: DatabaseSync, left: string, right: string) {
  const sheets = (digest: string) => canonicalJsonStringify(z.looseObject({ sheets: z.unknown() })
    .parse(JSON.parse(StateRow.parse(database.prepare("SELECT payload_json FROM workbook_payloads WHERE digest=?").get(digest)).payload_json)).sheets);
  return sheets(left) === sheets(right);
}

export function readRunWorkbookVersion(database: DatabaseSync, libraryId: string, versionId: string) {
  const row = database.prepare("SELECT payload_json FROM workbook_run_versions WHERE id=?").get(runWorkbookVersionId(libraryId, versionId));
  if (row === undefined) return undefined;
  const version = RunWorkbookVersionSchema.parse(JSON.parse(StateRow.parse(row).payload_json));
  const payload = StateRow.parse(database.prepare("SELECT payload_json FROM workbook_payloads WHERE digest=?").get(version.workbookDigest)).payload_json;
  if (version.libraryId !== libraryId || version.versionId !== versionId || sha256Hex(payload) !== version.workbookDigest)
    throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const workbook = decodeEditableWorkbook(EditableWorkbookWireSchema.parse(JSON.parse(payload)));
  if (workbook.libraryId !== libraryId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return deepFreeze({ contentRevision: version.contentRevision, workbook });
}

export function validateRunWorkbookVersions(database: DatabaseSync): number {
  const Row = z.strictObject({ id: z.string(), payload_json: z.string(), retained: z.literal(1) });
  let count = 0;
  for (const raw of database.prepare(`SELECT id,payload_json,EXISTS(SELECT 1 FROM workbook_payloads AS content
    WHERE content.digest=json_extract(workbook_run_versions.payload_json,'$.workbookDigest')
      AND json_extract(content.payload_json,'$.libraryId')=json_extract(workbook_run_versions.payload_json,'$.libraryId'))
    AS retained FROM workbook_run_versions`).iterate()) {
    const { id, payload_json } = Row.parse(raw);
    const { libraryId, versionId } = RunWorkbookVersionSchema.parse(JSON.parse(payload_json));
    if (id !== runWorkbookVersionId(libraryId, versionId)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    count++;
  }
  return count;
}

export function admitsRunReferenceAuthority(database: DatabaseSync, libraryId: string, operation: WorkbookOperation) {
  if (operation.source.kind !== "run-reference" || WorkbookReferenceWriteAuthoritySchema.safeParse(operation.source.authority).success) return true;
  const { authority } = operation.source, { change } = operation;
  return "versionId" in authority && change.kind === "patch" && change.expectedVersion !== undefined
    && readRunWorkbookVersion(database, libraryId, authority.versionId)?.contentRevision === change.expectedVersion;
}
