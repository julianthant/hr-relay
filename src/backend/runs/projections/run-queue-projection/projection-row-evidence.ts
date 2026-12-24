import { TERMINAL_QUEUE_STATUSES, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { OperatorReceiptProjection } from "../../../../models/trust/evidence.js";
import { deriveEvidenceEntryId, evidenceEntryRef } from "../../../../models/trust/evidence-identity.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { displayScalar } from "../../queries/data.js";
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

type FactSource = Readonly<{ nodeId: string; fieldPath: string }> | Readonly<{ kind: "result"; fieldPath: string }>;

function verifiedDetailValue(value: ReceiptValue, source: FactSource) {
  const node = "nodeId" in source;
  const obligation = node ? `node.${source.nodeId}` : "completion.terminal-result";
  const verification = value.verification.find(entry => entry.id === deriveEvidenceEntryId(value.receiptId, "verification", obligation));
  const factId = deriveEvidenceEntryId(value.receiptId, node ? "observation" : "output", node ? `${source.nodeId}.${source.fieldPath}` : source.fieldPath);
  const fact = (node ? value.observations : value.output).find(entry => entry.id === factId);
  if (verification?.obligation !== obligation || verification.verdict !== "verified" || !verification.evidence.includes(evidenceEntryRef(factId))
    || fact?.state !== "satisfied" || fact.source.kind === "operator-assertion" || fact.value.state !== "allowed") return undefined;
  return fact.value.value;
}

function detailInputValue(descriptor: AnyWorkflowDescriptor, run: RunRecord, path: string): unknown {
  let current: unknown = descriptor.canonicalInput.parse(run.input.parsed.value);
  for (const segment of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current) || !Object.hasOwn(current, segment)) {
      throw new ProjectionDegradedError("detail-input-condition-path-unavailable");
    }
    current = Reflect.get(current, segment);
  }
  return current;
}

type Detail = AnyWorkflowDescriptor["details"][number];
type PresentDetailValue = string | NonNullable<ReturnType<typeof verifiedDetailValue>>;

function detailValue(
  detail: Detail, descriptor: AnyWorkflowDescriptor, run: RunRecord, receipt: ReceiptValue,
): { state: "skip" } | { state: "missing"; reason: string } | { state: "present"; value: PresentDetailValue } {
  if (detail.display === "badge") return { state: "skip" };
  if (detail.display === "eid" && (!allowsSubjectIdentity(run, descriptor)
    || run.envelope.stepOmissions?.some(entry => entry.step === "searching" || entry.step === "cross-verify"))) return { state: "skip" };
  if (detail.when !== undefined) {
    const condition = detail.when.source.kind === "input" ? detailInputValue(descriptor, run, detail.when.source.fieldPath)
      : verifiedDetailValue(receipt, { kind: "result", fieldPath: detail.when.source.fieldPath });
    if (condition === undefined) return { state: "missing", reason: `detail ${detail.key} has no verified condition value` };
    if (condition !== detail.when.equals) return { state: "skip" };
  }
  const source = detail.source;
  if ("kind" in source && source.kind === "input-title") return { state: "skip" };
  const resolved = verifiedDetailValue(receipt, source);
  if (resolved === undefined) return { state: "missing", reason: `detail ${detail.key} has no verified value` };
  if (resolved === null || typeof resolved === "string" && resolved.trim() === "") return { state: "skip" };
  return { state: "present", value: resolved };
}

const words = new Map([
  ["signed", "Signed"], ["unsigned", "Unsigned"], ["historical", "Historical"], ["not-found", "Not found"], ["unable-to-access", "Unable to access"],
  ["committed", "Saved"], ["already-present", "Already saved"], ["skipped", "Skipped"], ["omitted", "Omitted"], ["preview", "Preview"],
  ["exact-page", "Exact page"], ["document-presence", "Document presence"],
]);
const employment = new Map([["active", "Active"], ["inactive", "Inactive"], ["on leave", "On leave"], ["leave of absence", "On leave"]]);

function formatDetail(detail: Detail, value: PresentDetailValue, descriptor: AnyWorkflowDescriptor): string | undefined {
  if (typeof value === "object") return undefined;
  if (detail.display === "eid") return EidSchema.parse(value);
  const text = displayScalar(value).trim();
  if (detail.key === "hr-status") return employment.get(text.toLowerCase());
  if (detail.key === "hire-result") return descriptor.outcomeProjection?.cases.find(entry => entry.value === text)?.label;
  if (["i9-status", "result", "disposition", "comparison-mode"].includes(detail.key)) return words.get(text);
  return text;
}

type Projection = Readonly<{
  run: RunRecord;
  descriptor: AnyWorkflowDescriptor | undefined;
  status: QueueSurfaceWire["status"];
  receipt: OperatorReceiptProjection | undefined;
  queueEid: string | undefined;
  lookup: (runId: string) => RunRecord | undefined;
}>;

function stepIdentity({ descriptor, queueEid, run, lookup }: Projection): QueueSurfaceWire["facts"] | undefined {
  if (queueEid === undefined || descriptor === undefined || !allowsSubjectIdentity(run, descriptor)) return undefined;
  const detail = descriptor.details.find(field => field.queueOrder !== undefined && field.display === "eid");
  if (detail === undefined || runCanaryValueTest(run, lookup)(queueEid)) return undefined;
  return { state: "present", value: [{ label: detail.label, value: queueEid }] };
}

export function projectDetailFacts(input: Projection): QueueSurfaceWire["facts"] {
  const { run, descriptor, status, receipt } = input;
  if (!TERMINAL_QUEUE_STATUSES.has(status)) return stepIdentity(input) ?? { state: "absent", reason: `run is ${status} and has not produced a terminal result` };
  if (receipt === undefined) return stepIdentity(input) ?? { state: "absent", reason: "no evidence receipt has been derived for this run, so its outputs are unknown" };
  if (descriptor === undefined || descriptor.details.length === 0) {
    if (receipt.value.output.length === 0) return { state: "absent", reason: "this run's evidence receipt records no output fact" };
    return { state: "absent", reason: descriptor === undefined
      ? "this workflow's detail declaration is unavailable" : "this workflow declares no detail fields" };
  }
  const value = receipt.value;
  assertReceiptIdentity(value, run.envelope, "detail-receipt-identity-mismatch");
  return receiptFacts(input, descriptor, value);
}

function priorIdentity(input: Projection, detail: Detail, receipt: ReceiptValue): string | undefined {
  const source = detail.source;
  if ("kind" in source && source.kind === "input-title") return undefined;
  const id = "nodeId" in source ? deriveEvidenceEntryId(receipt.receiptId, "observation", `${source.nodeId}.${source.fieldPath}`)
    : deriveEvidenceEntryId(receipt.receiptId, "output", source.fieldPath);
  if (("nodeId" in source ? receipt.observations : receipt.output).some(fact => fact.id === id)) return undefined;
  for (const step of detail.queueEidFrom ?? []) {
    const eid = verifiedDetailValue(receipt, step);
    if (eid != null && eid !== "") return EidSchema.parse(eid);
  }
  return input.queueEid;
}

function receiptFacts(input: Projection, descriptor: AnyWorkflowDescriptor, value: ReceiptValue): QueueSurfaceWire["facts"] {
  const { run, lookup } = input;
  const chips: { label: string; value: string }[] = [];
  const privateValue = runCanaryValueTest(run, lookup);
  let missing: string | undefined;
  for (const detail of descriptor.details) {
    if (detail.queueOrder === undefined) continue;
    const result = detailValue(detail, descriptor, run, value);
    if (result.state === "missing") {
      missing ??= result.reason;
      if (detail.display === "eid") {
        const eid = priorIdentity(input, detail, value);
        if (eid !== undefined && !privateValue(eid)) chips[detail.queueOrder - 1] = { label: detail.label, value: eid };
      }
      continue;
    }
    if (result.state === "skip" || privateValue(result.value)) continue;
    const text = formatDetail(detail, result.value, descriptor);
    if (text !== undefined) chips[detail.queueOrder - 1] = { label: detail.label, value: text };
  }
  if (chips.length > 0) return { state: "present", value: chips.filter(Boolean) };
  return { state: "absent", reason: missing ?? "this run has no applicable detail values" };
}
