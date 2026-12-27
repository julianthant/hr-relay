import { publishesCrmArchives } from "../../../../rules/crm-doc-download/documents.js";
import { sharedCrmRows } from "../../../../rules/crm-doc-download/reference.js";
import { CrmDocumentRowsSchema, CrmDocumentRowChoiceSchema } from "../../../../models/workflows/crm-doc-download/read-document-rows.js";
import { CrmDocumentSearchSchema } from "../../../../models/systems/crm/documents.js";
import { CrmEmptyDocumentsSchema, CrmPublishedDocumentsSchema } from "../../../../models/workflows/crm-doc-download/documents.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";
import { TERMINAL_QUEUE_STATUSES, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { OperatorReceiptProjection } from "../../../../models/trust/evidence.js";
import { deriveEvidenceEntryId } from "../../../../models/trust/evidence-identity.js";
import { EidSchema, LocalDateSchema } from "../../../../rules/identity/ids.js";
import { workStudyUsDate } from "../../../../rules/work-study/plan.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import type { StoredQueueFact } from "../../../storage/sqlite/run-state-facts.js";
import { isSalaryCostTransferReceipt } from "../../queries/run-detail/receipt-projection.js";
import { readStoredGateRecords, storedWorkflowView } from "../../queries/stored-run-read.js";
import { UNAVAILABLE_NOTIFICATION_SUMMARY } from "../../queries/stored-notification.js";
import { allowsSubjectIdentity, verifiedResultDisplayValue } from "../run-subject-title.js";
import { runCanaryValueTest } from "../served-run-projection.js";

export type WarningVerdict =
  | { kind: "not-terminal"; status: QueueSurfaceWire["status"] }
  | { kind: "unread" }
  | { kind: "withheld"; reason: string }
  | { kind: "none" }
  | { kind: "present"; count: number; first: string };

export function receiptWarningVerdict(
  status: QueueSurfaceWire["status"], receipt: OperatorReceiptProjection | undefined, retired: boolean,
): WarningVerdict {
  if (!TERMINAL_QUEUE_STATUSES.has(status)) return { kind: "not-terminal", status };
  if (receipt === undefined) return { kind: "unread" };
  const { warnings } = receipt.value;
  const first = warnings[0];
  if (first === undefined) return { kind: "none" };
  if (retired) return { kind: "present", count: warnings.length, first: UNAVAILABLE_NOTIFICATION_SUMMARY };
  const summary = isSalaryCostTransferReceipt(receipt.value) ? "Open the run for warning details." : first.summary;
  return { kind: "present", count: warnings.length, first: summary };
}

export function warningSummary(verdict: WarningVerdict):
  { state: "present"; count: number; first: string } | { state: "absent"; reason: string } {
  switch (verdict.kind) {
    case "not-terminal":
      return { state: "absent", reason: `run is ${verdict.status} and has not produced a terminal result` };
    case "unread":
      return { state: "absent", reason: "no evidence receipt has been derived for this run, so its warning set is unknown" };
    case "withheld":
      return { state: "absent", reason: verdict.reason };
    case "none":
      return { state: "absent", reason: "this run's evidence receipt records no warning" };
    case "present":
      return { state: "present", count: verdict.count, first: verdict.first };
  }
}

export function projectResultSubtitle(
  run: RunRecord, descriptor: AnyWorkflowDescriptor, receipt: OperatorReceiptProjection | undefined, fieldPath: string,
): QueueSurfaceWire["subtitle"] {
  const absent = { state: "absent", reason: "this run has no resolved EID available for its subtitle" } as const;
  if (receipt === undefined || !allowsSubjectIdentity(run, descriptor)) return absent;
  const raw = verifiedResultDisplayValue(run, receipt.value, fieldPath, "subtitle");
  if (raw === undefined) return absent;
  const eid = EidSchema.nullable().parse(raw);
  return eid === null ? absent : { state: "present", value: eid };
}

type ReceiptValue = OperatorReceiptProjection["value"];

function assertReceiptIdentity(value: ReceiptValue, run: RunRecord["envelope"], error: string): void {
  if (value.runId !== run.runId || value.traceId !== run.traceId || value.attempt !== run.attempt
    || value.workflowId !== run.workflow || value.descriptorFingerprint !== run.contractFingerprint
    || value.configFingerprint !== run.configFingerprint) throw new ProjectionDegradedError(error);
}

export function projectResultOutcome(
  run: RunRecord, receipt: OperatorReceiptProjection | undefined, projection: AnyWorkflowDescriptor["outcomeProjection"],
): QueueSurfaceWire["outcome"] {
  if (projection === undefined || receipt === undefined
    || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done") return undefined;
  const value = receipt.value;
  assertReceiptIdentity(value, run.envelope, "result-outcome-receipt-identity-mismatch");
  const verification = value.verification.find(entry => entry.id === deriveEvidenceEntryId(value.receiptId, "verification", "completion.terminal-result"));
  if (verification?.obligation !== "completion.terminal-result" || verification.verdict !== "verified") return undefined;
  const fact = value.output.find(entry => entry.id === deriveEvidenceEntryId(value.receiptId, "output", projection.fieldPath));
  if (fact?.state !== "satisfied" || fact.value.state !== "allowed") return undefined;
  const raw = fact.value.rawValue === undefined ? fact.value.value : fact.value.rawValue;
  const outcome = projection.cases.find(entry => entry.value === raw);
  if (outcome === undefined) throw new ProjectionDegradedError("result-outcome-value-undeclared");
  return { label: outcome.label, tone: outcome.tone };
}

type Detail = AnyWorkflowDescriptor["details"][number];

function factText(detail: Detail, value: string): string | undefined {
  const words = detail.queue?.words;
  if (detail.display === "date") {
    const iso = LocalDateSchema.safeParse(value);
    return iso.success ? workStudyUsDate(iso.data) : value;
  }
  return words === undefined ? value : Object.hasOwn(words, value) ? words[value] : undefined;
}

export function projectQueueFacts({ run, descriptor, stored, lookup }: Readonly<{
  run: RunRecord;
  descriptor: AnyWorkflowDescriptor | undefined;
  stored: readonly StoredQueueFact[];
  lookup: (runId: string) => RunRecord | undefined;
}>): QueueSurfaceWire["facts"] {
  if (descriptor === undefined) return { state: "absent", reason: "this workflow is no longer registered, so it declares no key facts" };
  if (stored.length === 0) return { state: "absent", reason: "no finished step of this run has recorded a key fact" };
  const privateValue = runCanaryValueTest(run, lookup);
  const facts = descriptor.details
    .flatMap(detail => detail.queue === undefined ? [] : [{ detail, queue: detail.queue }])
    .sort((left, right) => left.queue.order - right.queue.order)
    .flatMap(({ detail, queue }) => {
      const value = stored.find(fact => fact.key === detail.key)?.value;
      const text = value === undefined || privateValue(value) ? undefined : factText(detail, value);
      const label = publishesCrmArchives(descriptor) && detail.key === "people" ? "Saved" : detail.label;
      return text === undefined ? [] : [{ label, value: text, ...(queue.groupable === true ? { groupable: true as const } : {}) }];
    });
  return facts.length === 0 ? { state: "absent", reason: "this run has no key fact the Queue may show" } : { state: "present", value: facts };
}

const problemText = {
  shared: "Same roster row", "not-found": "Not found", ambiguous: "Several matches", search: "Could not search", duplicate: "Duplicate record",
  identity: "Cannot verify identity", download: "Could not download", empty: "No documents", selection: "Cannot select files", pdf: "Invalid PDF",
};

type DocumentAuthority = Pick<QueueProjectionReadDeps["authority"], "readRunResult" | "listCheckpoints" | "listGateResults">;

function savedResults(run: RunRecord, authority: DocumentAuthority) {
  const { workflow, runId, attempt, contractFingerprint } = run.envelope;
  if (run.completion?.kind !== "done") return undefined;
  const result = authority.readRunResult?.(runId);
  if (result === undefined || result.runId !== runId || result.attempt !== attempt || result.workflowId !== workflow
    || result.configSnapshotId !== run.envelope.configSnapshotId || result.configFingerprint !== run.envelope.configFingerprint
    || result.descriptorVersion !== run.envelope.descriptorVersion || result.contractFingerprint !== contractFingerprint || result.resultDigest !== run.completion.resultDigest) return undefined;
  return savedOutcomes(result.result.value);
}

function savedOutcomes(value: unknown) {
  if (value === null || typeof value !== "object" || !("outcomes" in value)) return undefined;
  return "state" in value ? CrmEmptyDocumentsSchema.parse(value).outcomes : CrmPublishedDocumentsSchema.parse(value).outcomes;
}

function documentResults(run: RunRecord, authority: DocumentAuthority, descriptor: AnyWorkflowDescriptor) {
  const { workflow, itemId, runId, attempt, contractFingerprint } = run.envelope;
  if (run.completion?.kind === "done") return savedResults(run, authority);
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "failed") return undefined;
  const checkpoints = authority.listCheckpoints(workflow, itemId, runId).filter(row => row.descriptorVersion === run.envelope.descriptorVersion
    && (row.claimGeneration === undefined || row.claimGeneration <= run.claimGeneration)
    && row.workflowId === workflow && row.runId === runId && row.itemId === itemId && row.attempt === attempt && row.contractFingerprint === contractFingerprint);
  const rows = checkpoints.findLast(row => row.nodeId === "document-rows");
  if (rows === undefined) {
    const search = checkpoints.findLast(row => row.nodeId === "document-records");
    return search === undefined ? undefined : CrmDocumentSearchSchema.parse(search.output.value).problems;
  }
  return rosterProblems(rows.output.value, run, authority, descriptor);
}

function rosterProblems(value: unknown, run: RunRecord, authority: DocumentAuthority, descriptor: AnyWorkflowDescriptor) {
  const captured = CrmDocumentRowsSchema.parse(value);
  const choice = captured.state === "resolved" ? undefined
    : readStoredGateRecords({ authority }, run, storedWorkflowView(() => descriptor, run.envelope.workflow))
      .find(row => row.runId === run.envelope.runId && row.nodeId === "document-row-choice");
  if (captured.state !== "resolved" && choice === undefined) return undefined;
  const selected = choice === undefined ? captured : CrmDocumentRowChoiceSchema.parse(choice.result.value);
  if (selected.referenceDigest !== captured.referenceDigest) throw new ProjectionDegradedError("crm-choice-mismatch");
  const conflicts = sharedCrmRows(selected);
  return conflicts.length ? conflicts : undefined;
}

export function projectDocumentResults(run: RunRecord, authority: DocumentAuthority, descriptor: AnyWorkflowDescriptor) {
  if (!publishesCrmArchives(descriptor) || run.lifecycle.state !== "terminal" || run.input.parsed.protectedBindings.length > 0) return {};
  const results = documentResults(run, authority, descriptor);
  if (results === undefined) return {};
  const raw = run.input.raw;
  if (raw === null || typeof raw !== "object" || !("people" in raw) || typeof raw.people !== "string") throw new ProjectionDegradedError("crm-input-unavailable");
  const submitted = raw.people.split(/[,;\n]/u).map(entry => entry.trim()).filter(Boolean);
  const labels = new Map(submitted.map(entry => [entry.toLowerCase(), entry]));
  const personResults = results.map(row => {
    const label = labels.get(row.subject.value.toLowerCase());
    if (label === undefined) throw new ProjectionDegradedError("crm-result-subject-mismatch");
    const value = "files" in row ? row.files === 1 ? "1 file saved" : `${String(row.files)} files saved` : problemText[row.problem];
    return { label, value };
  });
  return { personResults, ...documentSummary(results, run.completion?.kind === "done") };
}

function documentSummary(results: NonNullable<ReturnType<typeof documentResults>>, done: boolean) {
  const count = results.filter(row => "problem" in row && row.problem !== "empty").length;
  if (count > 0) {
    const summary = done ? `Rerun ${String(count)} failed download`
      : `${String(count)} ${results.some(row => "problem" in row && row.problem === "shared") ? "roster" : "search"} problem`;
    return { cardLine: count === 1 ? summary : `${summary}s` };
  }
  return results.some(row => "files" in row) ? {} : { cardLine: "No documents" };
}
