import type { RunRecord } from "../../../models/run/record.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import { EmergencyContactMemberResultSchema } from "../../../models/workflows/emergency-contact/result.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { onbaseImportKey } from "../../../models/systems/onbase/import-document.js";
import type { UcpathContactEffect } from "../../../models/systems/ucpath/emergency-contacts.js";
import { UcpathSaveEmergencyContact } from "../../../models/systems/ucpath/save-emergency-contact.js";
import { type approvedEmergencyContact, contactEffect, defaultEmergencyContactCountry } from "../../../rules/ucpath/emergency-contact.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveIdempotencyKeyDigest, TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { continuationEvidenceDigest, RunContinuationRefusedError, validateRunContinuation } from "./run-continuation.js";

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);

function assertRetainedContactEffect(saved: UcpathContactEffect, approved: UcpathContactEffect): void {
  if (![approved, defaultEmergencyContactCountry(approved)].some(effect => same(saved, effect))) {
    throw new RunContinuationRefusedError("finished-emergency-contact-filing-save-binding-mismatch");
  }
}

export function proveRetainedContactSave(repositories: AuthorityRepositories, { run, result }: { run: RunRecord; result: RunResultRecord },
  contact: ReturnType<typeof approvedEmergencyContact>) {
  const { runId, attempt, itemId, workflow, contractFingerprint, descriptorVersion } = run.envelope;
  const checkpoint = repositories.runCheckpoints.listByAttempt(workflow, itemId, "contact-preview", attempt)
    .filter(row => row.runId === runId).at(-1);
  const intents = repositories.writeIntents.listByRun(runId).filter(intent => intent.taskId === UcpathSaveEmergencyContact.id);
  const [intent] = intents;
  if (checkpoint === undefined || intent?.status !== "committed" || !same([checkpoint.contractFingerprint,
    checkpoint.descriptorVersion, checkpoint.assertion ?? null, checkpoint.output.reusedWrite ?? null], [contractFingerprint, descriptorVersion, null, null])
    || !same([intents.length, intent.runId, intent.runAttempt, intent.itemId, intent.workflowId, intent.system], [1, runId, attempt, itemId, workflow, "ucpath"])) throw new RunContinuationRefusedError("finished-emergency-contact-filing-save-unproved");
  const verified = TransactionOutcomeSchema.parse(checkpoint.output.value), completed = repositories.writeAttempts.get(intent.currentAttemptId);
  const proof = UcpathSaveEmergencyContact.writeSafety.completion.proofSchema.parse(intent.completionProof.value);
  if (verified.disposition !== "committed" || completed?.outcome.state !== "committed" || !same(
    [completed.runId, completed.runAttempt, completed.writeIntentId, completed.generation, completed.bindingProofDigest,
      completed.outcome.confirmedAt, completed.outcome.completionProof, verified.proof, verified.confirmedAt, proof.emplId],
    [runId, attempt, intent.writeIntentId, intent.generation, intent.bindingProofDigest, intent.confirmedAt, intent.completionProof,
      intent.completionProof, intent.confirmedAt, contact.emplId]))
    throw new RunContinuationRefusedError("finished-emergency-contact-filing-save-binding-mismatch");
  assertRetainedContactEffect(proof.effect, contactEffect(contact));
  if (run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done"
    && !same(EmergencyContactMemberResultSchema.parse(result.result.value), { disposition: "committed", proof })) throw new RunContinuationRefusedError("finished-emergency-contact-filing-save-result-mismatch");
  return { checkpoint: { runId, workflowId: workflow, itemId, nodeId: checkpoint.nodeId, attempt,
    claimGeneration: checkpoint.claimGeneration, digest: continuationEvidenceDigest(checkpoint) },
    intentId: intent.writeIntentId, attemptId: completed.writeAttemptId, bindingDigest: intent.bindingProofDigest };
}

export function requireFilingUnwritten(repositories: AuthorityRepositories, run: RunRecord, replacementRunId?: string) {
  const { workflow, itemId } = run.envelope, key = onbaseImportKey(OnbaseWorkflowCanonicalInputSchema.parse(run.input.parsed.value));
  const attempts = repositories.runs.listByItem({ workflow, itemId });
  if (attempts.some(attempt => attempt.lifecycle.state !== "terminal" && attempt.envelope.runId !== replacementRunId)) throw new RunContinuationRefusedError("finished-emergency-contact-filing-item-active");
  if (repositories.writeIntents.listByBusinessKey("onbase", deriveIdempotencyKeyDigest("onbase", key)).length !== 0
    || repositories.runCheckpoints.listByItem(workflow, itemId).some(row => row.nodeId === "import-document")
    || [...attempts, ...validateRunContinuation(repositories, run.envelope)]
      .some(attempt => repositories.writeIntents.listByRun(attempt.envelope.runId).length !== 0)) throw new RunContinuationRefusedError("finished-emergency-contact-filing-import-already-issued");
}
