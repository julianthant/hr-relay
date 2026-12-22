import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import { OnbaseCommitImport } from "../../../models/systems/onbase/upload-import.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import { AlreadyPresentProofSourceSchema, CommittedWriteProofSourceSchema } from "../../../models/write-safety/write-resolution.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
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
};

function admittedResult(run: RunRecord, result: RunResultRecord | undefined) {
  if (result === undefined) return undefined;
  const envelope = run.envelope;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.contractFingerprint !== envelope.contractFingerprint || result.descriptorVersion !== envelope.descriptorVersion
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId) {
    throw new Error("daily-records-result-identity-mismatch");
  }
  return result;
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

function lifecycleOutcome(run: RunRecord, failure: FailureRecord | undefined): DailyRecord["outcome"] {
  if (failure !== undefined) assertEvidenceIdentity(run, failure);
  const { lifecycle, envelope } = run;
  if (lifecycle.state === "parked-write" || failure?.writeState === "unknown" || failure?.writeState === "attempting") return "unknown";
  if (lifecycle.state !== "terminal") return "pending";
  if (lifecycle.outcome === "failed") return "failed";
  if (lifecycle.outcome === "cancelled") return "cancelled";
  if (lifecycle.outcome !== "done") return "unknown";
  return envelope.dryRun || envelope.shape === "preview" ? "preview" : "completed";
}

type Action = RunEvidenceReceipt["actions"][number];
type ActionFact = Pick<DailyRecord, "outcome" | "action"> & { suffix: string };

function isOnbaseImport(workflow: string) {
  return workflow === "onbase" || workflow === "onbase-import-document";
}

function isUploadAction(action: Action) {
  const proof = action.proved;
  return proof?.completion === "upload-verify" || proof?.system === "onbase" || action.taskId === OnbaseCommitImport.id;
}

function isValidOnbaseUpload(action: Action, workflow: RunRecord["envelope"]["workflow"]) {
  const proof = action.proved;
  return isOnbaseImport(workflow) && action.taskId === OnbaseCommitImport.id
    && proof?.system === "onbase" && proof.completion === OnbaseCommitImport.writeSafety.completion.kind;
}

function isVerifiedCommit(action: Action, preview: boolean) {
  const proof = action.proved;
  return !preview && action.writeState === "verified" && proof !== undefined
    && proof.proofSource !== "operator-attestation"
    && CommittedWriteProofSourceSchema.safeParse(proof.proofSource).success;
}

function actionFact(action: Action, preview: boolean, workflow: RunRecord["envelope"]["workflow"]): ActionFact | undefined {
  if (action.kind !== "commit") return undefined;
  const proof = action.proved;
  const detail = proof === undefined ? null : { system: proof.system, completion: proof.completion, at: proof.recordedAt };
  const base = { suffix: action.id, action: detail };
  const upload = isUploadAction(action);
  if (upload && !isValidOnbaseUpload(action, workflow)) return { ...base, outcome: "unknown", action: null };
  if (proof !== undefined && AlreadyPresentProofSourceSchema.safeParse(proof.proofSource).success) {
    return { ...base, outcome: "observed-existing" };
  }
  if (isVerifiedCommit(action, preview)) {
    return { ...base, outcome: upload && proof?.proofSource === "recovery-probe" ? "verified-recovery" : "verified-submission" };
  }
  return { ...base, outcome: "unknown" };
}

function recordActions(receipt: RunEvidenceReceipt | undefined, outcome: DailyRecord["outcome"], run: RunRecord): ActionFact[] {
  const { workflow, dryRun, shape } = run.envelope;
  const actions = receipt?.actions.flatMap(action => actionFact(action, dryRun || shape === "preview", workflow) ?? []) ?? [];
  if (actions.length === 0 || outcome === "preview" || outcome === "failed" || outcome === "cancelled" || outcome === "unknown" && !actions.some(action => action.outcome === "unknown")) {
    actions.push({ suffix: "run", outcome: outcome === "completed" && isOnbaseImport(workflow) ? "unknown" : outcome, action: null });
  }
  return actions;
}

export function dailyRecordRows(run: RunRecord, evidence: Evidence): DailyRecord[] {
  const { runId, itemId, attempt, parent, retryOf, enqueuedAt } = run.envelope;
  const receipt = admittedReceipt(run, evidence.receipt);
  const lifecycle = lifecycleOutcome(run, evidence.failure);
  const outcome = lifecycle === "completed" && receipt?.result === "partial" ? "unknown" : lifecycle;
  const actions = recordActions(receipt, outcome, run);
  const subject = dailyRecordSubject(run, admittedResult(run, evidence.result), evidence.checkpoints);
  const resolvedImport = !isOnbaseImport(run.envelope.workflow) || actions.some(({ outcome }) =>
    outcome === "observed-existing" || outcome === "verified-submission" || outcome === "verified-recovery");
  const base = { workflowId: evidence.workflow, day: evidence.day, runId, itemId, attempt,
    parentRunId: parent?.runId ?? null, ...(retryOf === undefined ? {} : { retryOfRunId: retryOf }),
    queuedAt: enqueuedAt, finishedAt: run.lifecycle.state === "terminal" ? run.lifecycle.endedAt : null,
    person: subject.eid === undefined || !resolvedImport ? null : { key: evidence.keyOf(subject.eid), label: subject.name ?? null },
    ...(subject.protectedSubject ? { identityRestricted: true as const } : {}),
    job: subject.job, document: subject.document, link: { section: "logs" as const, runId } };
  return actions.map(({ suffix, ...action }) => ({
    ...base, ...action, id: deriveStableUuid("daily-record", `${runId}:${String(attempt)}:${suffix}`),
  }));
}
