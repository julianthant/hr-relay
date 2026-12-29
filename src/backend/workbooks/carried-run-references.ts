import { HistoricalCapturedWorkbookWriteSourceSchema, historicalWorkbookSelection } from "../../models/dashboard/workbooks-historical.js";
import { CapturedWorkbookWriteSourceSchema, parseCurrentRunWorkbookReference, parseRunWorkbookReference, type RunWorkbookReference } from "../../models/dashboard/workbooks.js";
import type { SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import type { z } from "zod";
import { WorkbookReferenceReadRequestSchema, WorkbookReferenceReadSchema, encodeWorkbookReference } from "../../models/processing/workbooks/read-reference.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { projectCarriedKeyedReference, readReferenceRows, readWorkbookAtRevision } from "./reference-rows.js";
import { WorkbookLibraryError } from "./workbook-library-error.js";
import { verifyCurrentWorkbookReference, type WorkbookLibraryRepository } from "./workbook-library-service.js";

type RowOptions = Readonly<{ normalizeKey?: (key: string) => string; lookupKeyField?: string }>;
type WriteDeclaration = Readonly<{ keyFieldId: string; writableFields: readonly string[] }>;

function carriedReference(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue) {
  const versionId = historicalWorkbookSelection(bound);
  if (versionId === undefined) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const reference = projectCarriedKeyedReference(parseRunWorkbookReference(bound));
  const retained = repository.runVersion(reference.snapshot.libraryId, versionId);
  if (retained === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { versionId, retained, reference };
}

function atRevision(reference: RunWorkbookReference, contentRevision: number | null): RunWorkbookReference {
  const { request, snapshot } = reference;
  if (contentRevision === null || "mode" in request || !("sheetId" in request)) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  return { request: { ...request, expectedVersion: contentRevision }, snapshot: { ...snapshot, version: contentRevision } };
}

function liveReference(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue) {
  const current = parseCurrentRunWorkbookReference(bound);
  if (current !== undefined) return current;
  const { retained, reference } = carriedReference(repository, bound);
  return atRevision(reference, retained.contentRevision);
}

export function liveRunWorkbookReference(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue) {
  const reference = liveReference(repository, bound);
  return { reference, ...verifyCurrentWorkbookReference(repository, reference) };
}

export function readRunWorkbookSource(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue) {
  const reference = liveReference(repository, bound), { request, snapshot } = reference;
  if ("mode" in request || !("sheetId" in request) || snapshot.type.keyFieldId === null) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const { current, changed } = readWorkbookAtRevision(repository, snapshot.libraryId, snapshot.version);
  if (!changed) readReferenceRows({ workbook: current.workbook, request, snapshot, mode: "current", normalizeKey: key => key });
  return { reference, current, changed };
}

export function retainedRunWorkbookRows(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue, options: RowOptions = {}) {
  const { normalizeKey = (key: string) => key, lookupKeyField } = options;
  const current = parseCurrentRunWorkbookReference(bound);
  if (current !== undefined) return { reference: current, ...verifyCurrentWorkbookReference(repository, current, "retained", { normalizeKey, lookupKeyField }) };
  const { retained, reference } = carriedReference(repository, bound);
  const { request, snapshot } = reference;
  return { reference, ...readReferenceRows({ workbook: retained.workbook, request, snapshot, mode: "retained", normalizeKey, lookupKeyField }) };
}

export function runReferenceWriteSource(repository: WorkbookLibraryRepository,
  reference: Readonly<{ bound: SchemaBoundCanonicalValue; digest: string; value: RunWorkbookReference }>, runId: string, declaration: WriteDeclaration) {
  const { request } = reference.value;
  if ("mode" in request) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const shared = { keyFieldId: declaration.keyFieldId, requiredFields: [...request.fields], writableFields: [...declaration.writableFields] };
  if (parseCurrentRunWorkbookReference(reference.bound) === undefined) {
    const { versionId, retained, reference: carried } = carriedReference(repository, reference.bound);
    const live = atRevision(carried, retained.contentRevision);
    if (!("sheetId" in live.request)) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
    return { expectedVersion: live.snapshot.version, live, source: HistoricalCapturedWorkbookWriteSourceSchema.parse({ kind: "run-reference", runId,
      referenceDigest: reference.digest, authority: { versionId, sheetId: live.request.sheetId, ...shared } }) };
  }
  if (!("sheetId" in request)) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  return { expectedVersion: reference.value.snapshot.version, live: reference.value, source: CapturedWorkbookWriteSourceSchema.parse({ kind: "run-reference", runId,
    referenceDigest: reference.digest, authority: { contentRevision: reference.value.snapshot.version, sheetId: request.sheetId, ...shared } }) };
}

export function readRetainedWorkbookReference(repository: WorkbookLibraryRepository, bound: SchemaBoundCanonicalValue,
  commandValue: z.input<typeof WorkbookReferenceReadRequestSchema>) {
  const parsed = WorkbookReferenceReadRequestSchema.safeParse(commandValue);
  if (!parsed.success) throw new WorkbookLibraryError("WORKBOOK_INVALID", { cause: parsed.error });
  const command = parsed.data, { request, snapshot } = parseRunWorkbookReference(bound);
  if ("mode" in request) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  if (command.typeId !== request.typeId || snapshot.type.keyFieldId === null
    || request.fields.some(field => !snapshot.type.fields.includes(field))) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const { reference: captured, readRows } = retainedRunWorkbookRows(repository, bound);
  if ("mode" in captured.request) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const referenceDigest = sha256Hex(canonicalJsonStringify(bound));
  const { selectedRow: _selected, ...lookup } = captured.request;
  const reference = encodeWorkbookReference({ request: { ...lookup, keys: command.keys },
    snapshot: { ...captured.snapshot, rows: readRows(command.keys) } });
  return WorkbookReferenceReadSchema.parse({ state: "read", referenceDigest, reference, sources: [{ referenceDigest, reference }] });
}
