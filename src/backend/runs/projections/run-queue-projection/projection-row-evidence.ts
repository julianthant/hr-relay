import { I9CheckCanonicalInput } from "../../../../models/workflows/i9-check/input.js";
import { approvedI9Employee } from "../../../../rules/i9-check/retention.js";
import { referenceComparisonForGate } from "../../../../models/processing/workbooks/reference-fields.js";
import { TERMINAL_QUEUE_STATUSES, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { OperatorReceiptProjection } from "../../../../models/trust/evidence.js";
import { deriveEvidenceEntryId } from "../../../../models/trust/evidence-identity.js";
import { EidSchema, LocalDateSchema } from "../../../../rules/identity/ids.js";
import { workStudyUsDate } from "../../../../rules/work-study/plan.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { SAVE_ANSWER_HOLD } from "../../../storage/sqlite/write-answer-authority.js";
import type { StoredQueueFact } from "../../../storage/sqlite/run-state-facts.js";
import { UNAVAILABLE_NOTIFICATION_SUMMARY } from "../../queries/stored-notification.js";
import { allowsSubjectIdentity, verifiedResultDisplayValue } from "../run-subject-title.js";
import { runCanaryValueTest } from "../served-run-projection.js";

const GATE_CARD_LINES: ReadonlyMap<string, string> = new Map([
  ["approve-records", "Approve the records"],
  ["hire-review", "Review the hire"],
  ["identity-approval", "Approve or reject the match"],
  ["roster-choice", "Pick the roster row"],
  ["worksheet-row-choice", "Pick the rows"],
  ["document-row-choice", "Pick the rows"],
]);

export function gateCardLine(gateId: string): string {
  return GATE_CARD_LINES.get(gateId) ?? (referenceComparisonForGate(gateId) === undefined ? "Answer in Logs" : "Review the spreadsheet differences");
}

export function damageCardLine(message: string | undefined): string | undefined {
  return message === SAVE_ANSWER_HOLD ? "Save unverified. Do not save again" : message;
}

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
  const first = receipt.value.warnings[0];
  if (first === undefined) return { kind: "none" };
  return { kind: "present", count: receipt.value.warnings.length, first: retired ? UNAVAILABLE_NOTIFICATION_SUMMARY : first.summary };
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
  if (run.envelope.parent?.edgeId === "i9-people") {
    const eid = stored.find(fact => fact.key === "employee-id")?.value;
    if (eid !== undefined && !approvedI9Employee(I9CheckCanonicalInput.parse(run.input.parsed.value).recordId, eid)) {
      return { state: "absent", reason: "The employee ID differs from the approved record" };
    }
  }
  const privateValue = runCanaryValueTest(run, lookup);
  const facts = descriptor.details
    .flatMap(detail => detail.queue === undefined ? [] : [{ detail, queue: detail.queue }])
    .sort((left, right) => left.queue.order - right.queue.order)
    .flatMap(({ detail, queue }) => {
      const value = stored.find(fact => fact.key === detail.key)?.value;
      const text = value === undefined || privateValue(value) ? undefined : factText(detail, value);
      return text === undefined ? [] : [{ label: detail.label, value: text, ...(queue.groupable === true ? { groupable: true as const } : {}) }];
    });
  return facts.length === 0 ? { state: "absent", reason: "this run has no key fact the Queue may show" } : { state: "present", value: facts };
}
