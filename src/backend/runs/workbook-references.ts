import { HISTORICAL_WORKBOOK_SCHEMA_HASHES, historicalWorkbookSelection, projectHistoricalWorkbookRead } from "../../models/dashboard/workbooks-historical.js";
import { z } from "zod";
import { parseCurrentRunWorkbookReference, parseRunWorkbookReference, type RunWorkbookReference } from "../../models/dashboard/workbooks.js";
import type { WorkbookReferenceRowCandidateWireSchema } from "../../models/dashboard/run-detail.js";
import type { TimelineEventRecord } from "../../models/events/timeline.js";
import { decodeWorkbookReference, ReadWorkbookReference, WorkbookReferenceReadSchema } from "../../models/processing/workbooks/read-reference.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../../models/processing/workbooks/reference-choice.js";
import { CompareReferenceFields, REFERENCE_CHECK_ID, type ReadReferenceFieldsRequestSchema, ReferenceReviewSchema, referenceComparisonForGate } from "../../models/processing/workbooks/reference-fields.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveSchemaHash, type SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { parseCanonicalInputSnapshot } from "../../models/workflow/canonical-input.js";
import { deriveGateResultCheckpointFingerprint } from "../../models/workflow/gates.js";
import { CrmDocDownloadCanonicalInput } from "../../models/workflows/crm-doc-download/input.js";
import { ReadCrmDocumentRows, CrmDocumentRowCandidateSchema, type CrmDocumentRowCapturedCandidateSchema, CrmDocumentRowChoiceSchema, CRM_DOCUMENT_ROW_CHOICE_GATE_ID } from "../../models/workflows/crm-doc-download/read-document-rows.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import { EmergencyContactMemberInputSchema } from "../../models/workflows/emergency-contact-member/input.js";
import { I9_CHECK_REFERENCE, I9CheckStartCanonicalInput } from "../../models/workflows/i9-check/start.js";
import { OcrCanonicalInputSchema } from "../../models/workflows/ocr/input.js";
import { OCR_ROSTER_TYPE_ID } from "../../models/workflows/ocr/roster.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../models/workflows/onboarding/roster.js";
import { FingerprintSchema } from "../../rules/identity/ids.js";
import { parseI9RetentionRosterRow, resolveI9WorksheetRows } from "../../rules/i9-check/batch.js";
import { bindOcrRoster, ocrRosterNameUsable } from "../../rules/spreadsheets/ocr-roster.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { taskImplFingerprint } from "../../workflow-kit/fingerprints.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { readRunCheckpoint } from "../storage/sqlite/run-continuation.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { readRetainedWorkbookReference } from "../workbooks/workbook-library-service.js";

export type Reference = RunWorkbookReference;

const crmReferenceWorkflows = new Set(["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"]);
const i9ReferenceWorkflows = new Set(["i9-check-start", "i9-check-start-roster-reference", "i9-check-start-retention"]);
const ocrReferenceWorkflows = new Set(["ocr", "ocr-source-pages", "emergency-contact", "emergency-contact-read-document", "emergency-contact-members"]);
const batchReferenceWorkflows = new Set([...crmReferenceWorkflows, ...i9ReferenceWorkflows, ...ocrReferenceWorkflows]);

export function isBatchReferenceWorkflow(workflow: string): boolean {
  return batchReferenceWorkflows.has(workflow);
}

export function batchReferenceGateId(workflow: string) {
  return crmReferenceWorkflows.has(workflow) ? CRM_DOCUMENT_ROW_CHOICE_GATE_ID : WORKSHEET_ROW_CHOICE_GATE;
}

export function references(run: RunRecord): readonly Readonly<{ value: Reference; digest: string; bound: SchemaBoundCanonicalValue }>[] {
  const parsed = (run.input.workbookReferences ?? []).map(bound => ({
    value: parseRunWorkbookReference(bound),
    digest: sha256Hex(canonicalJsonStringify(bound)), bound,
  }));
  const identity = ({ bound, value }: typeof parsed[number]) => {
    const selected = parseCurrentRunWorkbookReference(bound) === undefined ? historicalWorkbookSelection(bound) : value.snapshot.version;
    return JSON.stringify([value.snapshot.libraryId, selected, value.snapshot.worksheets.map(sheet => sheet.sheetId)]);
  };
  if (new Set(parsed.map(identity)).size !== parsed.length) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return parsed;
}

export function referencesFor(run: RunRecord, typeId: string) {
  const found = references(run).filter(reference => reference.value.request.typeId === typeId);
  if (found.length === 0 || found.some(reference => "mode" in reference.value.request)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return found;
}

export function onbaseParentReferenceReview(repositories: AuthorityRepositories, run: RunRecord,
  command: z.output<typeof ReadReferenceFieldsRequestSchema>, selection: ReturnType<typeof referencesFor>) {
  const edge = run.envelope.parent;
  if (run.envelope.workflow !== "onbase" || edge?.edgeId !== "onbase-filing") return undefined;
  const parent = repositories.runs.get(edge.runId);
  if (parent?.envelope.workflow !== "emergency-contact-member" || repositories.deletedRuns.get(edge.runId) !== undefined) return undefined;
  if (repositories.dependencies.edgeForChild(edge.runId, run.envelope.runId).edgeId !== edge.edgeId) return undefined;
  const input = EmergencyContactMemberInputSchema.safeParse(parent.input.parsed.value);
  if (!input.success || input.data.record.assertedEid !== command.key) return undefined;
  const parentSelection = references(parent).filter(reference => reference.value.request.typeId === command.typeId);
  if (canonicalJsonStringify(parentSelection.map(reference => reference.digest).sort())
    !== canonicalJsonStringify(selection.map(reference => reference.digest).sort())) return undefined;

  const envelope = parent.envelope;
  const comparisonAt = (nodeId: string, through: string) => {
    const checkpoint = repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, nodeId, envelope.attempt)
      .filter(row => row.runId === envelope.runId && row.writtenAt <= through).at(-1);
    if (checkpoint === undefined || checkpoint.descriptorVersion !== envelope.descriptorVersion || checkpoint.contractFingerprint !== envelope.contractFingerprint
      || checkpoint.output.schemaHash !== deriveSchemaHash(CompareReferenceFields.output, "output")) return undefined;
    return { output: CompareReferenceFields.output.parse(checkpoint.output.value), assertion: checkpoint.assertion };
  };
  const reviews = repositories.gateResults.listByRun(edge.runId).map(gate => {
    const nodeId = referenceComparisonForGate(gate.gateId);
    if (nodeId === undefined || !("commandId" in gate) || gate.runId !== edge.runId || String(gate.nodeId) !== String(gate.gateId)
      || gate.result.schemaHash !== deriveSchemaHash(ReferenceReviewSchema, "output")
      || !ReferenceReviewSchema.safeParse(gate.result.value).success
      || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) return undefined;
    const comparison = comparisonAt(nodeId, gate.resolvedAt);
    if (comparison?.output.review !== true) return undefined;
    if (comparison.assertion !== undefined) {
      const result = envelope.stepOmissions?.find(entry => entry.workflow === undefined && entry.step === REFERENCE_CHECK_ID)?.facts.referenceResult;
      return comparison.assertion.step === REFERENCE_CHECK_ID && comparison.output.captured === null
        && (result === "Unconfirmed" || result === "Not checked") ? "manual" as const : undefined;
    }
    const start = comparisonAt("reference-fields-start", gate.resolvedAt);
    const captured = start?.assertion === undefined ? start?.output.captured ?? [] : [];
    return { mismatches: comparison.output.mismatches,
      missingSources: captured.filter(sheet => sheet.rows.length === 0).map(sheet => sheet.source) };
  });
  if (reviews.includes("manual")) return "manual" as const;
  const compared = reviews.filter(review => review !== undefined && review !== "manual");
  return compared.length === 0 ? undefined : {
    mismatches: compared.flatMap(review => review.mismatches),
    missingSources: [...new Set(compared.flatMap(review => review.missingSources))],
  };
}

const cellLabel = (value: z.infer<typeof WorkbookReferenceRowCandidateWireSchema>["values"][number]["value"]) =>
  value === null ? "" : typeof value === "object" ? value.value : String(value);

function crmCandidateWire(candidate: z.infer<typeof CrmDocumentRowCapturedCandidateSchema>): BatchCandidate {
  const { row, key } = candidate, { legalName, livedName } = row.names;
  return { sheetId: row.worksheetId, rowId: row.rowId,
    label: `${row.worksheetName} · ${cellLabel(legalName.lastName)}, ${cellLabel(legalName.firstName)} · ${row.rowId}`,
    referenceDigest: candidate.referenceDigest,
    values: [{ fieldId: "email", value: key }, { fieldId: "firstName", value: legalName.firstName }, { fieldId: "lastName", value: legalName.lastName },
      { fieldId: "middleName", value: legalName.middleName }, { fieldId: "roster.livedFirstName", value: livedName === null ? null : livedName.firstName },
      { fieldId: "roster.livedLastName", value: livedName === null ? null : livedName.lastName }, { fieldId: "roster.livedMiddleName", value: livedName === null ? null : livedName.middleName }],
  };
}

function referenceCheckpoint(repositories: AuthorityRepositories, run: RunRecord, nodeId: string,
  contract: Parameters<typeof taskImplFingerprint>[0], retained: boolean) {
  const checkpoint = readRunCheckpoint(repositories, run.envelope, nodeId, true);
  if (checkpoint === undefined) return undefined;
  const owner = checkpoint.runId === run.envelope.runId ? run : repositories.runs.get(checkpoint.runId);
  const historical = contract === ReadWorkbookReference && checkpoint.output.schemaHash === HISTORICAL_WORKBOOK_SCHEMA_HASHES.readOutput;
  if (owner === undefined || checkpoint.runId !== run.envelope.runId && run.envelope.continuation === undefined
    || canonicalJsonStringify(owner.input.parsed) !== canonicalJsonStringify(run.input.parsed)
    || canonicalJsonStringify(owner.input.workbookReferences) !== canonicalJsonStringify(run.input.workbookReferences)
    || checkpoint.workflowId !== run.envelope.workflow || checkpoint.itemId !== run.envelope.itemId
    || checkpoint.nodeId !== nodeId || checkpoint.attempt > run.envelope.attempt || Number(checkpoint.claimGeneration) > Number(owner.claimGeneration)
    || checkpoint.descriptorVersion !== run.envelope.descriptorVersion
    || checkpoint.contractFingerprint !== run.envelope.contractFingerprint
    || !retained && !historical && checkpoint.implFingerprint !== taskImplFingerprint(contract)
    || !historical && checkpoint.output.schemaHash !== deriveSchemaHash(contract.output, "output")) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  return checkpoint;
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

function crmReferenceRows(repositories: AuthorityRepositories, run: RunRecord, retained: boolean): BatchRows | undefined {
  const checkpoint = referenceCheckpoint(repositories, run, "document-rows", ReadCrmDocumentRows, retained);
  if (checkpoint === undefined) return undefined;
  const rows = ReadCrmDocumentRows.output.parse(checkpoint.output.value);
  const sources = referencesFor(run, ONBOARDING_ROSTER_TYPE_ID);
  const input = parseCanonicalInputSnapshot(CrmDocDownloadCanonicalInput, run.input.parsed);
  if (canonicalJsonStringify(rows.sourceDigests) !== canonicalJsonStringify(sources.map(source => source.digest))
    || canonicalJsonStringify(rows.people.map(person => person.subject)) !== canonicalJsonStringify(input.people)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  if (rows.state === "resolved") return undefined;
  return { typeId: ONBOARDING_ROSTER_TYPE_ID, gateId: CRM_DOCUMENT_ROW_CHOICE_GATE_ID, sources, sourceAttempt: checkpoint.attempt,
    checkpointDigest: sha256Hex(canonicalJsonStringify(checkpoint)), pending: rows.people.flatMap(person => {
      if (person.resolution.state === "resolved") return [];
      const legal = person.resolution.candidates[0]?.row.names.legalName;
      return [{ key: person.subject.value, reason: person.resolution.reason, title: legal === undefined ? "Worksheet rows" : `${cellLabel(legal.firstName)} ${cellLabel(legal.lastName)}`,
        candidates: person.resolution.candidates.map(candidate => crmCandidateWire(candidate)) }];
    }),
    complete: selections => ({ schemaHash: deriveSchemaHash(CrmDocumentRowChoiceSchema, "output"),
      value: CrmDocumentRowChoiceSchema.parse({ ...rows, state: "resolved", decision: "selected", people: rows.people.map(person => {
        if (person.resolution.state === "resolved") return person;
        const selected = selections.get(person.subject.value)?.candidate;
        const candidate = person.resolution.candidates.find(item =>
          item.referenceDigest === selected?.referenceDigest && item.row.worksheetId === selected.sheetId && item.row.rowId === selected.rowId);
        if (candidate === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
        return { ...person, resolution: { state: "resolved", selected: candidate } };
      }) }) }),
    choiceRefusal: (key, selected) => rows.people.some(person => person.subject.value === key && person.resolution.state === "resolve-required"
      && person.resolution.candidates.some(item => item.referenceDigest === selected.referenceDigest && item.row.worksheetId === selected.sheetId
        && item.row.rowId === selected.rowId && CrmDocumentRowCandidateSchema.safeParse(item).success)) ? undefined : invalidNameChoice,
  };
}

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

function worksheetCandidate(sources: BatchRows["sources"], match: Reference["snapshot"]["rows"][number]["matches"][number] & { referenceDigest: string }): BatchCandidate {
  const source = sources.find(source => source.digest === match.referenceDigest);
  const sheet = source?.value.snapshot.worksheets.find(sheet => sheet.sheetId === match.sheetId);
  if (source === undefined || sheet === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const label = `${source.value.snapshot.type.name} · ${sheet.name} · ${match.rowId}`;
  return { referenceDigest: FingerprintSchema.parse(match.referenceDigest), sheetId: match.sheetId, rowId: match.rowId, label,
    values: Object.entries(match.values).map(([fieldId, value]) => ({ fieldId, value })) };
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

export function batchReferenceRows(repositories: AuthorityRepositories, run: RunRecord, retained: boolean): BatchRows | undefined {
  const { workflow } = run.envelope;
  if (crmReferenceWorkflows.has(workflow)) return crmReferenceRows(repositories, run, retained);
  if (i9ReferenceWorkflows.has(workflow)) {
    if (run.envelope.descriptorVersion < 2) return undefined;
    const checkpoint = referenceCheckpoint(repositories, run, "read-reference", ReadWorkbookReference, retained);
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
  const canonical = run.input.parsed.value;
  if (!ocrReferenceWorkflows.has(workflow) || canonical === null || typeof canonical !== "object" || !Object.hasOwn(canonical, "rosterChoice")) return undefined;
  const input = (workflow.startsWith("emergency-contact") ? EmergencyContactInputSchema : OcrCanonicalInputSchema).parse(canonical);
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
