import { historicalWorkbookWriteMatches } from "../../models/dashboard/workbooks-historical.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { encodeSavedWorkbook, type SavedWorkbook, type WorkbookOperationReceipt, type WorkbookOperationRecord } from "../../models/dashboard/workbooks.js";
import { DECISION_CATALOG } from "./decisions/decision-catalog.js";
import type { DecisionAnswerer } from "./decisions/decision-answer.js";
import type { SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveStableUuid } from "../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { localDatePart } from "../../rules/time/clock.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { liveRunWorkbookReference, readRunWorkbookSource } from "../workbooks/carried-run-references.js";
import { workbookMatches } from "../workbooks/master-changes.js";
import { references, type Reference } from "./workbook-references.js";

export function referenceOfOperation(run: RunRecord, entry: WorkbookOperationRecord) {
  const source = entry.operation.source;
  const found = (source.kind !== "run" && source.kind !== "run-reference") || source.runId !== run.envelope.runId ? undefined
    : references(run).find(reference => reference.digest === source.referenceDigest && reference.value.snapshot.libraryId === entry.libraryId);
  if (found === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const change = entry.operation.change;
  if ("mode" in found.value.request || (change.kind !== "patch" && change.kind !== "add") || !found.value.request.keys.includes(change.key)
    || Object.keys(change.values).some(field => !found.value.request.fields.includes(field))) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  if (source.kind === "run-reference") {
    const verifyAuthority = () => {
      const authority = source.authority, request = found.value.request, snapshot = found.value.snapshot;
      const exactSource = "contentRevision" in authority
        ? "sheetId" in request && request.sheetId === authority.sheetId && snapshot.version === authority.contentRevision
        : !("sheetId" in request) && historicalWorkbookWriteMatches(found.bound, authority);
      if (!exactSource
        || !snapshot.worksheets.some(sheet => sheet.sheetId === authority.sheetId)
        || snapshot.type.keyFieldId !== authority.keyFieldId
        || authority.requiredFields.length !== request.fields.length
        || authority.requiredFields.some(field => !request.fields.includes(field))
        || Object.keys(change.values).some(field => !authority.writableFields.includes(field))) {
        throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      }
    };
    verifyAuthority();
  }
  return found;
}

export function rowAnswer(repositories: AuthorityRepositories, run: RunRecord, resolving: WorkbookOperationRecord, answer: DecisionAnswerer) {
  const event = repositories.timelineEvents.get(operationEventId(run.envelope.runId, resolving.libraryId, resolving.operation.operationId));
  if (event?.payload.kind !== "workbook-write-recorded" || event.payload.resolvedBy === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return answer(event.payload.resolvedBy, { id: "confirm", label: DECISION_CATALOG["workbook-row"].options[0]?.label ?? "Confirm row" }, event.payload.at);
}

export function operationEventId(runId: string, libraryId: string, operationId: string) {
  return deriveStableUuid("run-workbook-write", canonicalJsonStringify({ runId, libraryId, operationId }));
}

export function appendReceipt(repositories: AuthorityRepositories, run: RunRecord, receipt: WorkbookOperationReceipt, resolvedBy?: string) {
  const eventId = operationEventId(run.envelope.runId, receipt.libraryId, receipt.operationId);
  const digest = sha256Hex(canonicalJsonStringify(receipt));
  const existing = repositories.timelineEvents.get(eventId);
  if (existing !== undefined) {
    if (existing.payload.kind !== "workbook-write-recorded" || existing.payload.runId !== run.envelope.runId
      || existing.payload.libraryId !== receipt.libraryId || existing.payload.operationId !== receipt.operationId
      || existing.payload.receiptDigest !== digest) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    return;
  }
  repositories.timelineEvents.append({ schemaVersion: 1, eventId, workflow: run.envelope.workflow,
    scope: { kind: "run", runId: run.envelope.runId }, occurredAt: receipt.at, recordedAt: receipt.at,
    retentionDate: localDatePart(new Date(receipt.at)), source: { kind: "native" },
    payload: { kind: "workbook-write-recorded", runId: run.envelope.runId, workflow: run.envelope.workflow,
      attempt: run.envelope.attempt, traceId: run.envelope.traceId, claimGeneration: run.claimGeneration,
      libraryId: receipt.libraryId, operationId: receipt.operationId, receiptDigest: digest, at: receipt.at,
      ...(resolvedBy === undefined ? {} : { resolvedBy }) } });
}

export function capturedOperations(repositories: AuthorityRepositories, run: RunRecord) {
  const entries = repositories.workbooks.runOperations(run.envelope.runId)
    .filter(entry => (entry.operation.source.kind === "run" || entry.operation.source.kind === "run-reference") && entry.operation.source.referenceDigest !== undefined);
  for (const entry of entries) referenceOfOperation(run, entry);
  return entries;
}

export function resolvingEntry(entries: readonly WorkbookOperationRecord[], entry: WorkbookOperationRecord): WorkbookOperationRecord | undefined {
  return entries.find(candidate => candidate.libraryId === entry.libraryId && candidate.receipt.state === "applied"
    && candidate.operation.change.kind === "patch" && candidate.operation.change.resolves?.operationId === entry.operation.operationId);
}

function rowLabel(sheetName: string, rowNumber: number) {
  return `${sheetName} · Row ${rowNumber}`;
}

function sourceLabel(workbookName: string, label: string) {
  return `${JSON.stringify(workbookName)} · ${label}`;
}

function worksheetCandidates(reference: Reference, key: string, record: SavedWorkbook) {
  const capturedSheet = reference.snapshot.worksheets[0];
  const workbook = encodeSavedWorkbook(record).workbook;
  const sheet = workbook.sheets.find(item => item.id === capturedSheet?.sheetId);
  if (sheet === undefined || sheet.name !== capturedSheet?.name) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const bound = (field: string) => sheet.columnBindings?.filter(binding => binding.fieldId === field).length ?? 0;
  const fields = reference.request.fields;
  const keyFieldId = reference.snapshot.type.keyFieldId;
  if (keyFieldId === null) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  if (bound(keyFieldId) !== 1 || new Set(fields).size !== fields.length || fields.some(field => bound(field) !== 1)) {
    throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  }
  const candidates = workbookMatches({ ...workbook, sheets: [sheet] }, keyFieldId, key).map(match => {
    const rowNumber = sheet.rows.findIndex(row => row.id === match.rowId) + 1;
    const values = Object.fromEntries(fields.map(field => {
      const column = sheet.columnBindings?.findIndex(binding => binding.fieldId === field) ?? -1;
      return [field, match.row.cells[column]?.value ?? null];
    }));
    return { sheetId: sheet.id, rowId: match.rowId, values, label: rowLabel(sheet.name, rowNumber), rowNumber };
  });
  return { version: record.version, workbookName: workbook.name, candidates };
}

function liveCandidates(repositories: AuthorityRepositories, reference: Readonly<{ bound: SchemaBoundCanonicalValue }>, key: string) {
  const { reference: live, current } = liveRunWorkbookReference(repositories.workbooks, reference.bound);
  return worksheetCandidates(live, key, current);
}

function labelledSource(live: ReturnType<typeof worksheetCandidates>, several: boolean) {
  return { ...live, candidates: live.candidates.map(candidate => ({ ...candidate,
    label: several ? sourceLabel(live.workbookName, candidate.label) : candidate.label })) };
}

function requireDistinctLabels(labels: readonly string[]) {
  if (new Set(labels).size !== labels.length) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
}

export function liveRosterSources(repositories: AuthorityRepositories, group: ReturnType<typeof references>, key: string) {
  const sources = group.map(member => ({ member, live: labelledSource(liveCandidates(repositories, member, key), group.length > 1) }));
  requireDistinctLabels(sources.flatMap(({ live }) => live.candidates.map(candidate => candidate.label)));
  return sources;
}

export function readRosterSources(repositories: AuthorityRepositories, group: ReturnType<typeof references>, key: string) {
  const reads = group.map(member => {
    const { reference, current, changed } = readRunWorkbookSource(repositories.workbooks, member.bound);
    const live = labelledSource(worksheetCandidates(reference, key, current), group.length > 1);
    return { source: changed ? undefined : { member, live }, labels: live.candidates.map(candidate => candidate.label) };
  });
  const labels = reads.flatMap(read => read.labels);
  if (labels.length === 0) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  requireDistinctLabels(labels);
  const sources = reads.flatMap(({ source }) => source === undefined ? [] : [source]);
  return sources.length === reads.length ? { state: "current" as const, sources } : { state: "changed" as const };
}

export function liveOperationCandidates(repositories: AuthorityRepositories, reference: Readonly<{ bound: SchemaBoundCanonicalValue }>, entry: WorkbookOperationRecord, key: string) {
  if (entry.operation.source.kind !== "run-reference" || !("contentRevision" in entry.operation.source.authority))
    throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const { version, candidates } = liveCandidates(repositories, reference, key);
  return { version, candidates: candidates.map(({ sheetId, rowId, label, rowNumber }) => ({ sheetId, rowId, label, rowNumber })) };
}
export function expectedSourceChange(cause: unknown): cause is WorkbookLibraryError {
  return cause instanceof WorkbookLibraryError && (cause.code === "WORKBOOK_VERSION_CONFLICT"
    || cause.code === "WORKBOOK_NOT_FOUND" || cause.code === "WORKBOOK_REVISION_UNAVAILABLE");
}
