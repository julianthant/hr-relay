import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { CatalogedError } from "../../../../models/failures/cataloged-error.js";
import { UNREVIEWED_TRANSACTION } from "../../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import type { TaskId } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { WriteSafetyAuthorityError, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { rethrowIfOwnerLost } from "../../../runs/lifecycle/run-record-service.js";
import { readEarlierSave, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import { executeIdempotencyProbe, type ProbeReadDeps, type RuntimeProbeVerdict } from "../idempotency-probe.js";
import type { createTransactionTaskSteps, ProbeRole } from "./transaction-task-steps.js";
import { authorityReason, requireMatchingProof } from "./write-failure.js";

type ProbeServices = Readonly<{
  steps: Pick<ReturnType<typeof createTransactionTaskSteps>, "bufferTaskStep" | "preserveTaskFailure">;
  resolveInstance: (context: WriteSequencerContext, taskId: TaskId) => string;
}>;

type ProbeInput = Readonly<{
  context: WriteSequencerContext;
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
}>;

type LiveProbeInput = ProbeInput & Readonly<{
  role?: ProbeRole;
  recheck?: Readonly<{ transactionId?: string }>;
}>;

type PrewriteProbeInput = ProbeInput & Readonly<{
  keyDigest: string;
  businessKeyDigest: string;
  role?: ProbeRole;
}>;

type RetainedProbeInput = ProbeInput & Readonly<{ durable: Extract<WriteIntentRecord, { status: "committed" | "observed-present" }> }>;

async function runLiveProbe(
  deps: ProbeReadDeps,
  services: ProbeServices,
  input: LiveProbeInput,
): Promise<RuntimeProbeVerdict> {
  const { context, commitContract, commitInput, role = "probe", recheck } = input;
  context.signal.throwIfAborted();
  const instance = services.resolveInstance(context, commitContract.id);
  const step = services.steps.bufferTaskStep(context, role);
  let verdict: RuntimeProbeVerdict;
  try {
    verdict = await executeIdempotencyProbe({ ...deps, log: step.log }, {
      commitContract,
      commitInput,
      parkedRecheck: recheck !== undefined,
      ...(recheck?.transactionId === undefined ? {} : { transactionId: recheck.transactionId }),
      instance,
      signal: context.signal,
      screenshotOwner: { nodeId: String(context.node.id), attempt: context.run.envelope.attempt, log: context.captureLog ?? deps.log },
      onRecord: step.observe,
    });
    context.signal.throwIfAborted();
  } catch (error) {
    throw services.steps.preserveTaskFailure(context, role, error, step.finish);
  }
  step.finish("done");
  return verdict;
}

export function isUnreviewedTransaction(verdict: RuntimeProbeVerdict): boolean {
  return verdict.state === "unknown" && verdict.reason === UNREVIEWED_TRANSACTION;
}

export function indeterminateProbeError(verdict: RuntimeProbeVerdict, refusal: WriteSafetyAuthorityError): Error {
  if (verdict.state === "unknown" && (verdict.reason === "PENDING_TERMINATIONS" || verdict.reason === "TERMINATION_POSITION_UNPROVEN")) {
    return new CatalogedError(verdict.reason, { disposition: "refused", retryable: false, wireText: "catalog" }, ERROR_CATALOG[verdict.reason].text, { cause: refusal });
  }
  return isUnreviewedTransaction(verdict)
    ? new CatalogedError("TRANSACTION_NOT_REVIEWED", { disposition: "refused", retryable: false, wireText: "catalog" }, refusal.message, { cause: refusal })
    : refusal;
}

async function readPrewriteProbe(deps: ProbeReadDeps, services: ProbeServices, input: PrewriteProbeInput) {
  const { context, commitContract, keyDigest, businessKeyDigest } = input;
  let verdict: RuntimeProbeVerdict;
  try {
    verdict = await runLiveProbe(deps, services, input);
  } catch (error) {
    rethrowIfOwnerLost(error);
    throw new WriteSafetyAuthorityError(
      `pre-write probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} failed; `
        + "refusing to fence or click because the target state is unknown",
      authorityReason(context.run, "prewrite-probe-exception", "exception", error),
      error,
    );
  }
  if (verdict.state === "ambiguous" || verdict.state === "unknown") {
    const detail = verdict.state === "ambiguous"
      ? `found ${String(verdict.matches)} matches`
      : "is indeterminate";
    throw indeterminateProbeError(verdict, new WriteSafetyAuthorityError(
      `pre-write probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} ${detail}; `
      + "refusing to fence or click — "
      + "verify in the target system, then retry",
      authorityReason(context.run,
        verdict.state === "ambiguous" ? "prewrite-probe-ambiguous" : "prewrite-probe-unknown",
        "probe",
        verdict,
      ),
    ));
  }
  if (verdict.state === "absent" && verdict.evidence.idempotencyKeyDigest !== businessKeyDigest) {
    throw new WriteSafetyAuthorityError(
      `pre-write probe absent evidence does not match ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))}; `
      + "refusing to treat foreign evidence as absence",
      authorityReason(context.run, "prewrite-probe-foreign-absence", "probe", verdict),
    );
  }
  return verdict;
}

export function parseMatchingProof(
  input: Pick<ProbeInput, "commitContract" | "commitInput">,
  raw: unknown,
  intent?: WriteIntentRecord,
) {
  const decode = () => input.commitContract.writeSafety.completion.proofSchema.parse(raw);
  const proof = intent === undefined ? decode() : readEarlierSave(input.commitContract.id, decode, intent.writeIntentId);
  requireMatchingProof(input, proof, intent);
  return proof;
}

export function proofFromPresentProbe(
  input: Pick<ProbeInput, "commitContract" | "commitInput">,
  verdict: Extract<RuntimeProbeVerdict, { state: "present" }>,
  intent: WriteIntentRecord,
) {
  const raw: unknown = Reflect.apply(input.commitContract.writeSafety.completion.proofFromPresentProbe, undefined, [verdict]);
  const proof = input.commitContract.writeSafety.completion.proofSchema.parse(raw);
  requireMatchingProof(input, proof, intent);
  return proof;
}

async function requireCurrentPresence(deps: ProbeReadDeps, services: ProbeServices, input: RetainedProbeInput) {
  const { context, commitContract, durable } = input;
  const { currentPresence } = commitContract.writeSafety;
  if (currentPresence === undefined || (currentPresence.scope === "prior-run" && durable.status === "committed"
    && durable.runId === context.run.envelope.runId)) return;
  if (context.previewBinding !== undefined && context.previewBinding.samples.length > 0) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Preview samples cannot confirm a saved effect.");
  }
  const stored = durable.status === "committed" ? durable.completionProof : durable.observedProof;
  const verdict = await readPrewriteProbe(deps, services, {
    ...input, keyDigest: durable.idempotencyKeyDigest, role: "reuse-probe",
    businessKeyDigest: (durable.status === "committed" ? durable.occurrence?.businessKeyDigest : undefined) ?? durable.idempotencyKeyDigest,
  });
  const failure = (code = currentPresence.failureCode) => new TaskError(commitContract.id, code, ERROR_CATALOG[code].text);
  if (verdict.state !== "present") throw failure();
  const observed = proofFromPresentProbe(input, verdict, durable);
  if (Reflect.apply(currentPresence.matches, undefined, [parseMatchingProof(input, stored.value, durable), observed]) !== true) {
    throw failure(currentPresence.mismatchCode);
  }
}

export function createTransactionProbe(deps: ProbeReadDeps, services: ProbeServices) {
  return {
    runLiveProbe: (input: LiveProbeInput) => runLiveProbe(deps, services, input),
    readPrewriteProbe: (input: PrewriteProbeInput) => readPrewriteProbe(deps, services, input),
    requireCurrentPresence: (input: RetainedProbeInput) => requireCurrentPresence(deps, services, input),
  };
}
