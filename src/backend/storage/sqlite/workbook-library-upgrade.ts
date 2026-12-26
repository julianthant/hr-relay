import type { WorkbookCheckScope } from "./workbook-library-repository.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PredecessorWorkbookStateSchema } from "../../../models/dashboard/workbook-library.js";
import { historicalWorkbookSelection } from "../../../models/dashboard/workbooks-historical.js";
import { decodeEditableWorkbook, EditableWorkbookWireSchema, parseCurrentRunWorkbookReference, parseRunWorkbookReference, WorkbookReferenceWriteAuthoritySchema, type WorkbookOperation } from "../../../models/dashboard/workbooks.js";
import { RunStateSchema } from "../../../models/run/record.js";
import { SchemaBoundCanonicalValueSchema, type SchemaBoundCanonicalValue } from "../../../models/validation/schema-bound-value.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { projectCarriedKeyedReference, readReferenceRows } from "../../workbooks/reference-rows.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { stored } from "./workbook-storage-shared.js";

const WorkbookDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const WorkbookPayloadRowSchema = z.strictObject({ digest: WorkbookDigestSchema, payload_json: z.string() });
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
  const { workbookDigest } = digest.data;
  return { libraryId, versionId, workbookDigest, selected: parsed.data.selectedVersionId === versionId,
    ...readVersionWorkbook(database, libraryId, workbookDigest) };
}

type RetainedVersion = NonNullable<ReturnType<typeof retainedVersion>>;

function resolveRetainedVersion(database: DatabaseSync, bound: SchemaBoundCanonicalValue, retained: ReadonlyMap<string, RetainedVersion>) {
  const versionId = historicalWorkbookSelection(bound);
  if (versionId === undefined) return undefined;
  const reference = parseRunWorkbookReference(bound), { libraryId } = reference.snapshot;
  const version = retained.get(runWorkbookVersionId(libraryId, versionId)) ?? retainedVersion(database, libraryId, versionId);
  if (version !== undefined && !("mode" in reference.request)) {
    const { request, snapshot } = projectCarriedKeyedReference(reference);
    readReferenceRows({ workbook: version.workbook, request, snapshot, mode: "retained", normalizeKey: key => key });
  }
  return version;
}

export function collectRunWorkbookVersions(database: DatabaseSync) {
  const rows = database.prepare(`SELECT runs.id,runs.state,reference.value AS bound
    FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference WHERE runs.state<>'terminal'`).iterate();
  const retained = new Map<string, RetainedVersion>(), blockers = new Set<string>();
  for (const row of rows) {
    const { id, state, bound } = ActiveReferenceRow.parse(row);
    const reference = SchemaBoundCanonicalValueSchema.parse(JSON.parse(bound));
    if (parseCurrentRunWorkbookReference(reference) !== undefined) continue;
    try {
      const version = resolveRetainedVersion(database, reference, retained);
      if (version === undefined) blockers.add(`${id} (${state})`);
      else retained.set(runWorkbookVersionId(version.libraryId, version.versionId), version);
    } catch (cause) {
      if (!(cause instanceof WorkbookLibraryError) || !["WORKBOOK_STORAGE_CORRUPT", "WORKBOOK_VERSION_CONFLICT"].includes(cause.code)) throw cause;
      blockers.add(`${id} (${state})`);
    }
  }
  if (blockers.size > 0) {
    throw new Error(`workbook-no-versions-historical-reference-unresolvable: ${[...blockers].sort().join(", ")}. The captured workbook version is unavailable or cannot be read.`);
  }
  return () => insertRunWorkbookVersions(database, [...retained.entries()]);
}

function insertRunWorkbookVersions(database: DatabaseSync, versions: readonly [string, RetainedVersion][]) {
  const insert = database.prepare("INSERT INTO workbook_run_versions(id,payload_json) VALUES (?,?)");
  const restorePayload = database.prepare("INSERT INTO workbook_payloads(digest,payload_json) VALUES (?,?) ON CONFLICT(digest) DO NOTHING");
  for (const [id, { selected, libraryId, versionId, workbookDigest, json }] of versions) {
    const library = LibraryRow.parse(database.prepare("SELECT version,payload_json FROM workbook_library WHERE id=?").get(libraryId));
    const currentDigest = z.looseObject({ workbookDigest: WorkbookDigestSchema }).parse(JSON.parse(library.payload_json)).workbookDigest;
    const contentRevision = selected && sameSheets(database, libraryId, currentDigest, json) ? library.version : null;
    restorePayload.run(workbookDigest, json);
    insert.run(id, canonicalJsonStringify(RunWorkbookVersionSchema.parse({ libraryId, versionId, workbookDigest, contentRevision })));
  }
}

function sameSheets(database: DatabaseSync, libraryId: string, digest: string, snapshotJson: string) {
  const sheets = (json: string) => canonicalJsonStringify(z.looseObject({ sheets: z.unknown() }).parse(JSON.parse(json)).sheets);
  return sheets(readVersionWorkbook(database, libraryId, digest).json) === sheets(snapshotJson);
}

export function readRunWorkbookVersion(database: DatabaseSync, libraryId: string, versionId: string) {
  const row = database.prepare("SELECT payload_json FROM workbook_run_versions WHERE id=?").get(runWorkbookVersionId(libraryId, versionId));
  if (row === undefined) return undefined;
  const version = RunWorkbookVersionSchema.parse(JSON.parse(StateRow.parse(row).payload_json));
  if (version.libraryId !== libraryId || version.versionId !== versionId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return deepFreeze({ contentRevision: version.contentRevision, workbook: readVersionWorkbook(database, libraryId, version.workbookDigest).workbook });
}

export function validateWorkbookPayload(raw: unknown) {
  const { digest, payload_json: json } = WorkbookPayloadRowSchema.parse(raw);
  if (sha256Hex(json) !== digest) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const workbook = EditableWorkbookWireSchema.parse(JSON.parse(json));
  if (canonicalJsonStringify(workbook) !== json) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { digest, characters: json.length, workbook };
}

function readVersionWorkbook(database: DatabaseSync, libraryId: string, digest: string) {
  const row = database.prepare("SELECT digest,payload_json FROM workbook_payloads WHERE digest=?").get(digest);
  if (row === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const { workbook } = stored(() => validateWorkbookPayload(row));
  if (workbook.libraryId !== libraryId) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { workbook: decodeEditableWorkbook(workbook), json: z.string().parse(row.payload_json) };
}

function* affectedVersions(database: DatabaseSync, select: string, scope: WorkbookCheckScope) {
  if (scope.runVersionIds.size > 0) {
    const byId = database.prepare(`${select} WHERE id=?`);
    for (const id of scope.runVersionIds) yield byId.get(id);
  }
  if (scope.payloadDigests.size === 0) return;
  const byDigest = database.prepare(`${select} WHERE json_extract(payload_json,'$.workbookDigest')=?`);
  for (const digest of scope.payloadDigests) {
    for (const row of byDigest.iterate(digest)) {
      if (!scope.runVersionIds.has(z.string().parse(row.id))) yield row;
    }
  }
}

export function validateRunWorkbookVersions(database: DatabaseSync, scope?: WorkbookCheckScope): number {
  const Row = z.strictObject({ id: z.string(), payload_json: z.string(), retained: z.literal(1), digest: WorkbookDigestSchema, library: z.string() });
  const select = `SELECT id,payload_json,json_extract(payload_json,'$.workbookDigest') AS digest,
    json_extract(payload_json,'$.libraryId') AS library,EXISTS(SELECT 1 FROM workbook_payloads AS content
    WHERE content.digest=json_extract(workbook_run_versions.payload_json,'$.workbookDigest')
      AND json_extract(content.payload_json,'$.libraryId')=json_extract(workbook_run_versions.payload_json,'$.libraryId'))
    AS retained FROM workbook_run_versions`;
  const rows = scope === undefined ? database.prepare(select).iterate() : affectedVersions(database, select, scope);
  const checked = new Set(scope?.payloadDigests);
  let count = 0;
  for (const raw of rows) {
    const { id, payload_json, digest, library } = Row.parse(raw);
    const { libraryId, versionId, workbookDigest } = RunWorkbookVersionSchema.parse(JSON.parse(payload_json));
    if (digest !== workbookDigest || library !== libraryId || id !== runWorkbookVersionId(libraryId, versionId)) {
      throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    }
    if (scope !== undefined && !checked.has(workbookDigest)) {
      readVersionWorkbook(database, libraryId, workbookDigest);
      checked.add(workbookDigest);
    }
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
