import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import { AlreadyPresentProofSourceSchema, CommittedWriteProofSourceSchema } from "../../../models/write-safety/write-resolution.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { assertTrustEvidenceIdentity } from "../trust/run-reader.js";
import { dailyRecordSubject } from "./daily-records-subject.js";

export type DailyRecordKey = (eid: string) => Fingerprint;
type Evidence = {
  workflow: DailyRecord["workflowId"];
  day: string;
  keyOf: DailyRecordKey;
  receipt: RunEvidenceReceipt | undefined;
  result: RunResultRecord | undefined;
  failure: FailureRecord | undefined;
  checkpoints: Pick<AuthorityRepositories["runCheckpoints"], "latest">;
};

function admittedResult(run: RunRecord, result: RunResultRecord | undefined) {
  if (result === undefined) return undefined;
  const envelope = run.envelope;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.contractFingerprint !== envelope.contractFingerprint || result.descriptorVersion !== envelope.descriptorVersion
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId) {
    throw new Error("daily-records-result-identity-mismatch");
  }
  return result.result.value;
}

function admittedReceipt(run: RunRecord, receipt: RunEvidenceReceipt | undefined) {
  if (receipt === undefined) return undefined;
  assertTrustEvidenceIdentity(run, receipt, "daily records receipt");
  if (receipt.descriptorFingerprint !== run.envelope.contractFingerprint || receipt.configFingerprint !== run.envelope.configFingerprint) {
    throw new Error("daily-records-receipt-fingerprint-mismatch");
  }
  return receipt;
}

function lifecycleOutcome(run: RunRecord, failure: FailureRecord | undefined): DailyRecord["outcome"] {
  if (failure !== undefined) assertTrustEvidenceIdentity(run, failure, "daily records failure");
  const { lifecycle, envelope } = run;
  if (lifecycle.state === "parked-write" || failure?.writeState === "unknown" || failure?.writeState === "attempting") return "unknown";
  if (lifecycle.state !== "terminal") return "pending";
  if (lifecycle.outcome === "failed") return "failed";
  if (lifecycle.outcome === "cancelled") return "cancelled";
  if (lifecycle.outcome !== "done") return "unknown";
  return envelope.dryRun || envelope.shape === "preview" ? "preview" : "completed";
}

type Action = RunEvidenceReceipt["actions"][number];
type ActionFact = Pick<DailyRecord, "outcome" | "action"> & { suffix: string; document?: string };

function actionFact(action: Action, preview: boolean): ActionFact | undefined {
  if (action.kind !== "commit") return undefined;
  const proof = action.proved;
  const detail = proof === undefined ? null : { system: proof.system, completion: proof.completion, at: proof.recordedAt };
  const base = { suffix: action.id, action: detail };
  if (proof !== undefined && AlreadyPresentProofSourceSchema.safeParse(proof.proofSource).success) {
    return { ...base, outcome: "observed-existing", ...proofDocument(action) };
  }
  if (!preview && action.writeState === "verified" && proof !== undefined && proof.proofSource !== "operator-attestation"
    && CommittedWriteProofSourceSchema.safeParse(proof.proofSource).success) {
    return { ...base, outcome: "verified-submission", ...proofDocument(action) };
  }
  return { ...base, outcome: "unknown" };
}

function proofDocument(action: Action): { document?: string } {
  if (action.proved?.system !== "onbase" || action.proved.completion !== "upload-verify") return {};
  const field = action.proved.values.find(value => value.key === "savedDocument.documentId" || value.key === "documentId");
  return field?.state === "allowed" && typeof field.value === "string" && /^[1-9]\d{0,23}$/u.test(field.value)
    ? { document: field.value } : {};
}

function recordActions(receipt: RunEvidenceReceipt | undefined, outcome: DailyRecord["outcome"], preview: boolean): ActionFact[] {
  const actions = receipt?.actions.flatMap(action => actionFact(action, preview) ?? []) ?? [];
  if (actions.length === 0 || outcome === "preview" || outcome === "failed" || outcome === "unknown" && !actions.some(action => action.outcome === "unknown")) {
    actions.push({ suffix: "run", outcome, action: null });
  }
  return actions;
}

export function dailyRecordRows(run: RunRecord, evidence: Evidence): DailyRecord[] {
  const { runId, itemId, attempt, parent, enqueuedAt, dryRun, shape } = run.envelope;
  const subject = dailyRecordSubject(run, admittedResult(run, evidence.result), evidence.checkpoints);
  const receipt = admittedReceipt(run, evidence.receipt);
  const base = { workflowId: evidence.workflow, day: evidence.day, runId, itemId, attempt,
    parentRunId: parent?.runId ?? null, queuedAt: enqueuedAt, finishedAt: run.lifecycle.state === "terminal" ? run.lifecycle.endedAt : null,
    person: subject.eid === undefined ? null : { key: evidence.keyOf(subject.eid), label: subject.name ?? null },
    ...(subject.protectedSubject ? { identityRestricted: true as const } : {}),
    job: subject.job, document: subject.document, link: { section: "logs" as const, runId } };
  const lifecycle = lifecycleOutcome(run, evidence.failure);
  const outcome = lifecycle === "completed" && receipt?.result === "partial" ? "unknown" : lifecycle;
  const actions = recordActions(receipt, outcome, dryRun || shape === "preview");
  return actions.map(({ suffix, document, ...action }) => ({
    ...base, ...action, id: `${runId}:${String(attempt)}:${suffix}`, document: subject.protectedSubject ? null : document ?? base.document,
  }));
}
