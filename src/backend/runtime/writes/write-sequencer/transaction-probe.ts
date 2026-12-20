import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import type { TaskId } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { WriteSafetyAuthorityError, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { rethrowIfOwnerLost } from "../../../runs/lifecycle/run-record-service.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import { executeIdempotencyProbe, type ProbeReadDeps, type RuntimeProbeVerdict } from "../idempotency-probe.js";
import type { createTransactionTaskSteps, ProbeRole } from "./transaction-task-steps.js";
import { authorityReason } from "./write-failure.js";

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

type RetainedProbeInput = ProbeInput & Readonly<{ durable: WriteIntentRecord }>;

/** Beat ① live probe on a separate read lease. */
async function runLiveProbe(
  deps: ProbeReadDeps,
  services: ProbeServices,
  input: LiveProbeInput,
): Promise<RuntimeProbeVerdict> {
  const { context, commitContract, commitInput, role = "probe", recheck } = input;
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
  } catch (error) {
    throw services.steps.preserveTaskFailure(context, role, error, step.finish);
  }
  step.finish("done");
  return verdict;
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
    throw new WriteSafetyAuthorityError(
      `pre-write probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} ${detail}; `
      + "refusing to fence or click — "
      + "verify in the target system, then retry",
      authorityReason(context.run,
        verdict.state === "ambiguous" ? "prewrite-probe-ambiguous" : "prewrite-probe-unknown",
        "probe",
        verdict,
      ),
    );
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

async function requireHistoricalContactPresent(
  deps: ProbeReadDeps,
  services: ProbeServices,
  input: RetainedProbeInput,
): Promise<void> {
  const { context, commitContract, durable } = input;
  if (commitContract.id !== "ucpath/save-emergency-contact" || durable.status !== "committed"
    || durable.runId === context.run.envelope.runId) return;
  if (context.previewBinding !== undefined && context.previewBinding.samples.length > 0) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Preview samples cannot confirm an earlier Save.");
  }
  const verdict = await readPrewriteProbe(deps, services, {
    ...input, keyDigest: durable.idempotencyKeyDigest,
    businessKeyDigest: durable.occurrence?.businessKeyDigest ?? durable.idempotencyKeyDigest,
    role: "reuse-probe",
  });
  if (verdict.state === "absent") {
    throw new TaskError(commitContract.id, "WRITE_COMMITTED_EFFECT_ABSENT", ERROR_CATALOG.WRITE_COMMITTED_EFFECT_ABSENT.text);
  }
}

export function requireMatchingRetainedProof(
  { commitContract, commitInput }: Pick<ProbeInput, "commitContract" | "commitInput">,
  durable: WriteIntentRecord,
  proof: unknown,
): void {
  const matches = commitContract.writeSafety.matchesRetainedProof;
  if (matches !== undefined && (durable.taskId !== commitContract.id || Reflect.apply(matches, undefined, [commitInput, proof]) !== true)) {
    throw new Error(`${commitContract.id} retained proof does not match the current request`);
  }
}

export function requiresI9ReuseProof(taskId: TaskId): boolean {
  return taskId === "i9/create-profile" || taskId === "i9/create-remote-record";
}

async function requireFreshI9ReuseProof(
  deps: ProbeReadDeps,
  services: ProbeServices,
  input: RetainedProbeInput,
): Promise<void> {
  const { context, commitContract, durable } = input;
  if (context.previewBinding !== undefined && context.previewBinding.samples.length > 0) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Preview samples cannot confirm a saved I-9 record.");
  }
  const stored = durable.status === "committed" ? durable.completionProof
    : durable.status === "observed-present" ? durable.observedProof : undefined;
  if (stored === undefined) throw new Error("I-9 reuse requires a settled write proof");
  const verdict = await readPrewriteProbe(deps, services, {
    ...input, keyDigest: durable.idempotencyKeyDigest,
    businessKeyDigest: (durable.status === "committed" ? durable.occurrence?.businessKeyDigest : undefined) ?? durable.idempotencyKeyDigest,
    role: "reuse-probe",
  });
  if (verdict.state !== "present") {
    throw new TaskError(commitContract.id, "I9_WRITE_REFUSED", ERROR_CATALOG.I9_WRITE_REFUSED.text,
      { cause: new Error("i9-retained-effect-not-present") });
  }
  const completion = commitContract.writeSafety.completion;
  const observed = completion.proofSchema.parse(Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]));
  if (canonicalJsonStringify(observed) !== canonicalJsonStringify(stored.value)) {
    throw new TaskError(commitContract.id, "I9_WRITE_REFUSED", ERROR_CATALOG.I9_WRITE_REFUSED.text,
      { cause: new Error("i9-retained-proof-mismatch") });
  }
}

export function createTransactionProbe(deps: ProbeReadDeps, services: ProbeServices) {
  return {
    runLiveProbe: (input: LiveProbeInput) => runLiveProbe(deps, services, input),
    readPrewriteProbe: (input: PrewriteProbeInput) => readPrewriteProbe(deps, services, input),
    requireHistoricalContactPresent: (input: RetainedProbeInput) => requireHistoricalContactPresent(deps, services, input),
    requireFreshI9ReuseProof: (input: RetainedProbeInput) => requireFreshI9ReuseProof(deps, services, input),
  };
}
