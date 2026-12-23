import type { BatchCandidate, BatchRows } from "./workbook-references.js";
import { FingerprintSchema } from "../../rules/identity/ids.js";
import { historicalWorkbookSelection } from "../../models/dashboard/workbooks-historical.js";
import type { z } from "zod";
import { parseCurrentRunWorkbookReference, parseRunWorkbookReference, type RunWorkbookReference } from "../../models/dashboard/workbooks.js";
import { CompareReferenceFields, REFERENCE_CHECK_ID, type ReadReferenceFieldsRequestSchema, ReferenceReviewSchema, referenceComparisonForGate } from "../../models/processing/workbooks/reference-fields.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveSchemaHash, type SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint } from "../../models/workflow/gates.js";
import { EmergencyContactMemberInputSchema } from "../../models/workflows/emergency-contact-member/input.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";

export type Reference = RunWorkbookReference;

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

export function matchesRegisteredWorkflow(run: RunRecord, descriptor: AnyWorkflowDescriptor): boolean {
  const { schemaHash, value } = run.input.parsed;
  return descriptor.version === run.envelope.descriptorVersion && descriptor.contractFingerprint === run.envelope.contractFingerprint
    && schemaHash === deriveSchemaHash(descriptor.canonicalInput, "output") && descriptor.canonicalInput.safeParse(value).success;
}

export function runInputField(run: RunRecord, field: string): unknown {
  const input = run.input.parsed.value;
  return input !== null && typeof input === "object" ? Reflect.get(input, field) : undefined;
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
  const manualReview = (comparison: NonNullable<ReturnType<typeof comparisonAt>>) => {
    const result = envelope.stepOmissions?.find(entry => entry.workflow === undefined && entry.step === REFERENCE_CHECK_ID)?.facts.referenceResult;
    return comparison.assertion?.step === REFERENCE_CHECK_ID && comparison.output.captured === null
      && (result === "Unconfirmed" || result === "Not checked") ? "manual" as const : undefined;
  };
  const reviews = repositories.gateResults.listByRun(edge.runId).map(gate => {
    const nodeId = referenceComparisonForGate(gate.gateId);
    if (nodeId === undefined || !("commandId" in gate) || gate.runId !== edge.runId || String(gate.nodeId) !== String(gate.gateId)
      || gate.result.schemaHash !== deriveSchemaHash(ReferenceReviewSchema, "output")
      || !ReferenceReviewSchema.safeParse(gate.result.value).success
      || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) return undefined;
    const comparison = comparisonAt(nodeId, gate.resolvedAt);
    if (comparison?.output.review !== true) return undefined;
    if (comparison.assertion !== undefined) return manualReview(comparison);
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

export function worksheetCandidate(sources: BatchRows["sources"], match: Reference["snapshot"]["rows"][number]["matches"][number] & { referenceDigest: string }): BatchCandidate {
  const source = sources.find(source => source.digest === match.referenceDigest);
  const sheet = source?.value.snapshot.worksheets.find(sheet => sheet.sheetId === match.sheetId);
  if (source === undefined || sheet === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const label = `${source.value.snapshot.type.name} · ${sheet.name} · ${match.rowId}`;
  return { referenceDigest: FingerprintSchema.parse(match.referenceDigest), sheetId: match.sheetId, rowId: match.rowId, label,
    values: Object.entries(match.values).map(([fieldId, value]) => ({ fieldId, value })) };
}
