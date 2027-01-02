import { inquiryCheck } from "../projections/inquiry-check.js";
import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { RunRecord } from "../../../models/run/record.js";
import { readRunPreviewResult, terminalEvidenceResult, type RunResultRecord } from "../../../models/run/result.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import { AlreadyPresentProofSourceSchema, CommittedWriteProofSourceSchema } from "../../../models/write-safety/write-resolution.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import type { RecordsUploadProof, WorkflowRecords } from "../../../workflow-kit/records-declaration.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { dailyRecordSubject } from "./daily-records-subject.js";

export type DailyRecordKey = (eid: string) => Fingerprint;
type Evidence = {
  workflow: DailyRecord["workflowId"];
  day: string;
  keyOf: DailyRecordKey;
  receipt: RunEvidenceReceipt | undefined;
  result: RunResultRecord | undefined;
  failure: FailureRecord | undefined;
  checkpoints: Pick<AuthorityRepositories["runCheckpoints"], "listByRunAttempt">;
  records: WorkflowRecords;
  verifiedIdentity?: (eid: string) => boolean;
  unresolvedSave?: boolean;
};

function admittedResult(run: RunRecord, result: RunResultRecord | undefined) {
  if (result === undefined) return undefined;
  const envelope = run.envelope;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.contractFingerprint !== envelope.contractFingerprint || result.descriptorVersion !== envelope.descriptorVersion
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId) {
    throw new Error("daily-records-result-identity-mismatch");
  }
  return terminalEvidenceResult(result) === undefined && readRunPreviewResult(result) === undefined ? result : undefined;
}

function admittedReceipt(run: RunRecord, receipt: RunEvidenceReceipt | undefined) {
  if (receipt === undefined) return undefined;
  assertEvidenceIdentity(run, receipt);
  if (receipt.descriptorFingerprint !== run.envelope.contractFingerprint || receipt.configFingerprint !== run.envelope.configFingerprint) {
    throw new Error("daily-records-receipt-fingerprint-mismatch");
  }
  return receipt;
}

function assertEvidenceIdentity(run: RunRecord, evidence: Pick<RunEvidenceReceipt, "runId" | "workflowId" | "traceId" | "attempt">) {
  const { runId, workflow, traceId, attempt } = run.envelope;
  if (evidence.runId !== runId || evidence.workflowId !== workflow || evidence.traceId !== traceId || evidence.attempt !== attempt) {
    throw new Error("TRUST_EVIDENCE_IDENTITY_MISMATCH");
  }
}

function unresolvedCancelled(run: RunRecord, unresolvedSave: boolean) {
  const { lifecycle } = run;
  return lifecycle.state === "terminal" && lifecycle.outcome === "cancelled" && unresolvedSave;
}

function unknownLifecycle(run: RunRecord, failure: FailureRecord | undefined, unresolvedSave: boolean) {
  const { lifecycle } = run;
  if (lifecycle.state === "parked-write" || failure?.writeState === "unknown" || failure?.writeState === "attempting") return true;
  return unresolvedCancelled(run, unresolvedSave);
}

function lifecycleOutcome(run: RunRecord, failure: FailureRecord | undefined, unresolvedSave: boolean): DailyRecord["outcome"] {
  if (failure !== undefined) assertEvidenceIdentity(run, failure);
  const { lifecycle, envelope } = run;
  if (unknownLifecycle(run, failure, unresolvedSave)) return "unknown";
  if (lifecycle.state !== "terminal") return "pending";
  if (lifecycle.outcome === "failed") return "failed";
  if (lifecycle.outcome === "cancelled") return "cancelled";
  if (lifecycle.outcome !== "done") return "unknown";
  return envelope.dryRun || envelope.shape === "preview" ? "preview" : "completed";
}

type Action = RunEvidenceReceipt["actions"][number];
type ActionFact = Pick<DailyRecord, "outcome" | "action"> & { suffix: string };

type UploadRules = { own: RecordsUploadProof | undefined; declared: readonly RecordsUploadProof[] };

function isUploadAction(action: Action, declared: readonly RecordsUploadProof[]) {
  const proof = action.proved;
  return proof?.completion === "upload-verify" || declared.some(({ taskId, system, ownsSystem }) =>
    action.taskId === taskId || ownsSystem === true && proof?.system === system);
}

function isDeclaredUpload(action: Action, own: RecordsUploadProof | undefined) {
  const proof = action.proved;
  return own !== undefined && action.taskId === own.taskId && proof?.system === own.system && proof.completion === "upload-verify";
}

function isVerifiedCommit(action: Action, preview: boolean) {
  const proof = action.proved;
  return !preview && action.writeState === "verified" && proof !== undefined
    && proof.proofSource !== "operator-attestation"
    && CommittedWriteProofSourceSchema.safeParse(proof.proofSource).success;
}

function actionFact(action: Action, preview: boolean, uploads: UploadRules): ActionFact | undefined {
  if (action.kind !== "commit") return undefined;
  const proof = action.proved;
  const detail = proof === undefined ? null : { system: proof.system, completion: proof.completion, at: proof.recordedAt };
  const base = { suffix: action.id, action: detail };
  if (isUploadAction(action, uploads.declared) && !isDeclaredUpload(action, uploads.own)) return { ...base, outcome: "unknown", action: null };
  if (proof !== undefined && AlreadyPresentProofSourceSchema.safeParse(proof.proofSource).success) {
    return { ...base, outcome: "observed-existing" };
  }
  if (isVerifiedCommit(action, preview)) {
    return { ...base, outcome: proof?.proofSource === "recovery-probe" ? "verified-recovery" : "verified-submission" };
  }
  return { ...base, outcome: "unknown" };
}

function recordActions(receipt: RunEvidenceReceipt | undefined, outcome: DailyRecord["outcome"], { run, uploads }: { run: RunRecord; uploads: UploadRules }): ActionFact[] {
  const { dryRun, shape } = run.envelope;
  const actions = receipt?.actions.flatMap(action => actionFact(action, dryRun || shape === "preview", uploads) ?? []) ?? [];
  if (actions.length === 0 || outcome === "preview" || outcome === "failed" || outcome === "cancelled" || outcome === "unknown" && !actions.some(action => action.outcome === "unknown")) {
    actions.push({ suffix: "run", outcome: outcome === "completed" && uploads.own !== undefined ? "unknown" : outcome, action: null });
  }
  return actions;
}

export function dailyRecordRows(run: RunRecord, evidence: Evidence): DailyRecord[] {
  const { runId, itemId, attempt, parent, retryOf, enqueuedAt } = run.envelope;
  const receipt = admittedReceipt(run, evidence.receipt);
  const lifecycle = lifecycleOutcome(run, evidence.failure, evidence.unresolvedSave === true);
  const outcome = lifecycle === "completed" && receipt?.result === "partial" ? "unknown" : lifecycle;
  const { records } = evidence;
  const declaration = records.of(run.envelope.workflow);
  const checked = inquiryCheck(run, receipt, () => evidence.result);
  const actions: ActionFact[] = checked !== undefined ? [{ suffix: "staff-check", outcome: "checked-by-staff",
    action: { system: "servicenow", completion: "upload-verify", at: checked.at, staffCheck: checked.label } }]
    : recordActions(receipt, outcome, { run, uploads: { own: declaration?.upload, declared: records.uploads } });
  const subject = dailyRecordSubject(run, admittedResult(run, evidence.result), evidence.checkpoints, evidence);
  const base = { workflowId: evidence.workflow, day: evidence.day, runId, itemId, attempt,
    parentRunId: parent?.runId ?? null, ...(retryOf === undefined ? {} : { retryOfRunId: retryOf }),
    queuedAt: enqueuedAt, finishedAt: run.lifecycle.state === "terminal" ? run.lifecycle.endedAt : null,
    person: subject.eid === undefined ? null : { key: evidence.keyOf(subject.eid), label: subject.name ?? null },
    ...(subject.protectedSubject ? { identityRestricted: true as const } : {}),
    ...(subject.unavailableReason === undefined ? {} : { unavailableReason: subject.unavailableReason }),
    job: subject.job, document: subject.document, link: { section: "logs" as const, runId } };
  return actions.map(({ suffix, ...action }) => ({
    ...base, ...action, id: deriveStableUuid("daily-record", `${runId}:${String(attempt)}:${suffix}`),
  }));
}
