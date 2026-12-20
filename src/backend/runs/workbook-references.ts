import { StandaloneOcrCanonicalValue } from "../../models/workflows/standalone-ocr/input.js";
import { HISTORICAL_WORKBOOK_SCHEMA_HASHES, projectHistoricalWorkbookRead } from "../../models/dashboard/workbooks-historical.js";
import { z } from "zod";
import type { WorkbookReferenceRowCandidateWireSchema } from "../../models/dashboard/run-detail.js";
import type { TimelineEventRecord } from "../../models/events/timeline.js";
import { decodeWorkbookReference, ReadWorkbookReference, WorkbookReferenceReadSchema } from "../../models/processing/workbooks/read-reference.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../models/processing/workbooks/reference-choice.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveSchemaHash, type SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { parseCanonicalInputSnapshot } from "../../models/workflow/canonical-input.js";
import { CRM_DOCUMENT_ROW_CHOICE_GATE_ID } from "../../models/workflows/crm-doc-download/read-document-rows.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import { I9_CHECK_REFERENCE, I9CheckStartCanonicalInput } from "../../models/workflows/i9-check/start.js";
import { OcrCanonicalInputSchema } from "../../models/workflows/ocr/input.js";
import { OCR_ROSTER_TYPE_ID } from "../../models/workflows/ocr/roster.js";
import { parseI9RetentionRosterRow, resolveI9WorksheetRows } from "../../rules/i9-check/batch.js";
import { bindOcrRoster, ocrRosterNameUsable } from "../../rules/spreadsheets/ocr-roster.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { readRetainedWorkbookReference } from "../workbooks/carried-run-references.js";
import { referenceCheckpoint } from "./workbook-reference-checkpoint.js";
import { crmReferenceRows } from "./workbook-crm-rows.js";
import { references, referencesFor, worksheetCandidate, type Reference } from "./workbook-sources.js";

const crmReferenceWorkflows = new Set(["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"]);
const i9ReferenceWorkflows = new Set(["i9-check-start", "i9-check-start-roster-reference", "i9-check-start-retention"]);
const ocrReferenceWorkflows = new Set(["ocr", "ocr-source-pages", "standalone-ocr", "standalone-ocr-read-document", "emergency-contact", "emergency-contact-read-document", "emergency-contact-members"]);
const batchReferenceWorkflows = new Set([...crmReferenceWorkflows, ...i9ReferenceWorkflows, ...ocrReferenceWorkflows]);

export function isBatchReferenceWorkflow(workflow: string): boolean {
  return batchReferenceWorkflows.has(workflow);
}

export function batchReferenceGateId(workflow: string) {
  return crmReferenceWorkflows.has(workflow) ? CRM_DOCUMENT_ROW_CHOICE_GATE_ID : WORKSHEET_ROW_CHOICE_GATE;
}

export type BatchCandidate = z.output<typeof WorkbookReferenceRowCandidateWireSchema> & { referenceDigest: string };
export type BatchSelection = Readonly<{ candidate: BatchCandidate; record: TimelineEventRecord }>;
export type BatchRows = Readonly<{
  typeId: string; gateId: string;
  sources: readonly { digest: string; value: Reference }[];
  sourceAttempt: number; checkpointDigest: string;
  pending: readonly { key: string; reason: "row-missing" | "row-ambiguous"; title: string; candidates: readonly BatchCandidate[] }[];
  complete(selections: ReadonlyMap<string, BatchSelection>): SchemaBoundCanonicalValue;
  choiceRefusal?(key: string, candidate: BatchCandidate): string | undefined;
}>;

const invalidNameChoice = "This row's name cells are invalid. Correct the worksheet or choose another row.";
const invalidRetentionChoice = "This retention roster row is invalid. Correct the worksheet or choose another row.";

function worksheetBatchRows(data: Omit<BatchRows, "gateId" | "complete">): BatchRows {
  const anchor = data.sources[0];
  if (anchor === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return { ...data, gateId: WORKSHEET_ROW_CHOICE_GATE, complete: selections => ({
    schemaHash: deriveSchemaHash(WorksheetRowChoiceSchema, "output"),
    value: WorksheetRowChoiceSchema.parse({ decision: "selected", referenceDigest: anchor.digest, rows: data.pending.map(({ key }) => {
      const candidate = selections.get(key)?.candidate;
      if (candidate === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
      return { key, referenceDigest: candidate.referenceDigest, sheetId: candidate.sheetId, rowId: candidate.rowId };
    }) }),
  }) };
}

function i9EvidenceMatches(sources: ReturnType<typeof referencesFor>, read: z.output<typeof WorkbookReferenceReadSchema>) {
  return sources.length === read.sources.length && sources.every(({ digest, value }, index) => {
    const proof = read.sources[index];
    const captured = value.snapshot;
    const keys = new Map(captured.rows.map(row => [row.key, canonicalJsonStringify(row)]));
    return proof?.referenceDigest === digest && proof.reference.snapshot.libraryId === captured.libraryId
      && proof.reference.snapshot.version === captured.version
      && canonicalJsonStringify(proof.reference.snapshot.worksheets) === canonicalJsonStringify(captured.worksheets)
      && canonicalJsonStringify(proof.reference.snapshot.type) === canonicalJsonStringify(captured.type)
      && canonicalJsonStringify(proof.reference.request.fields) === canonicalJsonStringify(value.request.fields)
      && decodeWorkbookReference(proof.reference).snapshot.rows.every(row => !keys.has(row.key) || keys.get(row.key) === canonicalJsonStringify(row));
  });
}

function assertCurrentI9Evidence(repositories: AuthorityRepositories, sources: ReturnType<typeof referencesFor>,
  read: z.output<typeof WorkbookReferenceReadSchema>) {
  if (sources.some(({ value }) => repositories.workbooks.read(value.snapshot.libraryId)?.version !== value.snapshot.version)) return;
  const request = { typeId: I9_CHECK_REFERENCE.typeId, keys: read.reference.request.keys };
  const current = sources.map(({ bound }) => {
    const { referenceDigest, reference } = readRetainedWorkbookReference(repositories.workbooks, bound, request);
    return { referenceDigest, reference };
  });
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(read.sources)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
}

function i9ReferenceRows(repositories: AuthorityRepositories, run: RunRecord, retained: boolean): BatchRows | undefined {
  if (run.envelope.descriptorVersion < 2) return undefined;
  const checkpoint = referenceCheckpoint(repositories, run, retained, { nodeId: "read-reference", contract: ReadWorkbookReference });
  if (checkpoint === undefined) return undefined;
  const historical = checkpoint.output.schemaHash === HISTORICAL_WORKBOOK_SCHEMA_HASHES.readOutput;
  const read = WorkbookReferenceReadSchema.parse(historical
    ? projectHistoricalWorkbookRead(checkpoint.output, run.input.workbookReferences ?? []) : checkpoint.output.value);
  const sources = referencesFor(run, I9_CHECK_REFERENCE.typeId);
  const pending = resolveI9WorksheetRows(read).flatMap(({ key, resolution }) => resolution.state !== "ambiguous" ? []
    : [{ key, reason: "row-ambiguous" as const, title: "Retention roster rows",
      candidates: resolution.rows.map(row => worksheetCandidate(sources, row)) }]);
  if (pending.length === 0) return undefined;
  if (!i9EvidenceMatches(sources, read))
    throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  if (!retained && !historical) assertCurrentI9Evidence(repositories, sources, read);
  return worksheetBatchRows({ typeId: I9_CHECK_REFERENCE.typeId, sources, pending, sourceAttempt: checkpoint.attempt,
    checkpointDigest: sha256Hex(canonicalJsonStringify(checkpoint)),
    choiceRefusal: (key, candidate) => {
      const { asOf } = parseCanonicalInputSnapshot(I9CheckStartCanonicalInput, run.input.parsed);
      const cells = Object.fromEntries(candidate.values.map(({ fieldId, value }) => [fieldId, value]));
      try {
        return parseI9RetentionRosterRow(cells, asOf).eid === key ? undefined : invalidRetentionChoice;
      } catch (cause) {
        if (!(cause instanceof z.ZodError)) throw cause;
        return invalidRetentionChoice;
      }
    } });
}

export function batchReferenceRows(repositories: AuthorityRepositories, run: RunRecord, retained: boolean): BatchRows | undefined {
  const { workflow } = run.envelope;
  if (crmReferenceWorkflows.has(workflow)) return crmReferenceRows(repositories, run, retained);
  if (i9ReferenceWorkflows.has(workflow)) return i9ReferenceRows(repositories, run, retained);
  const canonical = run.input.parsed.value;
  if (!ocrReferenceWorkflows.has(workflow) || canonical === null || typeof canonical !== "object" || !Object.hasOwn(canonical, "rosterChoice")) return undefined;
  const schema = workflow.startsWith("emergency-contact") ? EmergencyContactInputSchema
    : workflow.startsWith("standalone-ocr") ? StandaloneOcrCanonicalValue : OcrCanonicalInputSchema;
  const input = schema.parse(canonical);
  if (input.rosterChoice === "not-required") return undefined;
  if (input.roster === null) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const sources = references(run).filter(reference => reference.value.request.typeId === OCR_ROSTER_TYPE_ID);
  const { roster, conflicts } = bindOcrRoster(sources.map(source => source.bound), input.roster.readAt);
  if (conflicts.size === 0 || canonicalJsonStringify(roster) !== canonicalJsonStringify(input.roster)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const pending = [...conflicts].map(([key, rows]) => ({ key, reason: "row-ambiguous" as const, title: "Employee roster rows",
    candidates: rows.map(row => worksheetCandidate(sources, row)) }));
  return worksheetBatchRows({ typeId: OCR_ROSTER_TYPE_ID, sources, pending, sourceAttempt: run.envelope.attempt,
    checkpointDigest: sha256Hex(canonicalJsonStringify(run.input.parsed)),
    choiceRefusal: (_key, candidate) =>
      ocrRosterNameUsable(candidate.values.find(cell => cell.fieldId === "fullName")?.value ?? null) ? undefined : invalidNameChoice });
}

export { references, referencesFor, onbaseParentReferenceReview, type Reference } from "./workbook-sources.js";
