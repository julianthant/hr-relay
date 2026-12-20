import type { RunRecord } from "../../../../models/run/record.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { probeVerdictSchema, type WriteAuthorityReason, type WriteAuthorityReasonCode, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { AnyTask, BrowserDriver } from "../../../../workflow-kit/task.js";
import type { WriteIntentParkCode } from "../../../storage/sqlite/write-commit-contracts.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import { isFreshOccurrenceProof } from "../../gates/repeat-proof.js";
import { beginBoundedTask, RunnableTaskSchema, taskCtx, type BoundedTaskDeps } from "../bounded-task.js";
import type { RuntimeProbeVerdict } from "../idempotency-probe.js";
import { runMandatorySavedVerification } from "../mandatory-saved-verification.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import { authorityReason, containsSchemaFailure, PostFenceWriteFailure, postFenceTaskFailure, requireMatchingProof } from "./write-failure.js";

type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;
type Completion = AnyCommitTaskContract["writeSafety"]["completion"];
type ReadbackCompletion = Exclude<Completion, { kind: "receipt" }>;
type PresentVerdict = Extract<RuntimeProbeVerdict, { state: "present" }>;
type VerificationSteps = Pick<ReturnType<typeof createTransactionTaskSteps>, "bufferTaskStep" | "preserveTaskFailure" | "reportDiagnosticFailure">;
type VerificationServices = Readonly<{
  steps: VerificationSteps;
  requireTask: (taskId: string, role: string) => AnyTask;
}>;

type ProofCapture = Readonly<{
  context: WriteSequencerContext;
  signal: AbortSignal;
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
  driver: BrowserDriver;
  rawCommitOutput: unknown;
  captureScreenshot: () => Promise<void>;
  intent: AttemptingIntent;
}>;

type VerificationFailure = Readonly<{
  parkCode: WriteIntentParkCode;
  message: string;
  code: WriteAuthorityReasonCode;
  kind: WriteAuthorityReason["evidence"]["kind"];
  evidence: unknown;
  cause?: unknown;
}>;

type VerificationInput = ProofCapture & Readonly<{
  envelope: RunRecord["envelope"];
  diagnosticFailure?: Readonly<{ error: unknown }>;
  captureFailure?: Readonly<{ error: unknown }>;
}>;

function postFence(input: ProofCapture, detail: VerificationFailure): PostFenceWriteFailure {
  const { intent, context } = input;
  return new PostFenceWriteFailure({
    writeIntentId: intent.writeIntentId,
    generation: intent.generation,
    intentVersion: intent.version,
    parkCode: detail.parkCode,
    message: detail.message,
    authorityReason: authorityReason(context.run, detail.code, detail.kind, detail.evidence),
    ...(detail.cause === undefined ? {} : { cause: detail.cause }),
  });
}

function prepareOutput(input: ProofCapture): JsonValue {
  const { commitContract } = input;
  try {
    return JsonValueSchema.parse(commitContract.output.parse(input.rawCommitOutput));
  } catch (error) {
    throw postFence(input, {
      parkCode: "unknown",
      message: `${commitContract.id} clicked, but its output does not parse; the landing state is unknown`,
      code: "commit-output-schema-failure",
      kind: "exception",
      evidence: error,
      cause: error,
    });
  }
}

function callbackProof(input: ProofCapture, completion: Completion, outputValue: JsonValue): JsonValue {
  try {
    const raw: unknown = Reflect.apply(completion.proofFromOutput, undefined, [outputValue]);
    const proof = completion.proofSchema.parse(raw);
    requireMatchingProof(input, proof, input.intent);
    return JsonValueSchema.parse(proof);
  } catch (error) {
    throw postFence(input, {
      parkCode: "unknown",
      message: `${input.commitContract.id} clicked, but its receipt failed validation — refusing to report success`,
      code: "commit-receipt-proof-schema-failure",
      kind: "exception",
      evidence: error,
      cause: error,
    });
  }
}

async function readSavedEffect(
  deps: BoundedTaskDeps, services: VerificationServices, input: ProofCapture, completion: ReadbackCompletion,
): Promise<RuntimeProbeVerdict> {
  const { steps, requireTask } = services;
  let verdict: RuntimeProbeVerdict;
  let verifyStep: ReturnType<VerificationSteps["bufferTaskStep"]> | undefined;
  try {
    const verifyTask = requireTask(completion.verify.taskId, `${completion.kind} verifier`);
    const verifyInput: unknown = verifyTask.contract.input.parse(input.commitInput);
    const step = steps.bufferTaskStep(input.context, "verify");
    verifyStep = step;
    const invocation = beginBoundedTask(
      deps, completion.verify.taskId, input.signal,
      { run: (innerSignal, recordData) => {
        const run = RunnableTaskSchema.parse(verifyTask.impl.run);
        return run({
          input: verifyInput,
          ctx: { ...taskCtx(completion.verify.taskId, innerSignal, recordData, step.log), driver: input.driver },
        });
      },
      onRecord: batch => step.observe(completion.verify.taskId, batch) },
    );
    const { raw } = await invocation.bounded.finally(() => invocation.settlement);
    await input.captureScreenshot();
    verdict = probeVerdictSchema(completion.proofSchema).parse(verifyTask.contract.output.parse(raw));
  } catch (error) {
    const preserved = verifyStep === undefined ? error : steps.preserveTaskFailure(input.context, "verify", error, verifyStep.finish);
    throw postFence(input, {
      parkCode: "unknown",
      message: `${completion.verify.taskId} could not set up or verify the landing state after the click`,
      code: "post-click-verifier-exception",
      kind: "exception",
      evidence: preserved,
      cause: preserved,
    });
  }
  verifyStep.finish("done");
  return verdict;
}

function refuseUnproved(
  input: ProofCapture, completion: ReadbackCompletion, verdict: Exclude<RuntimeProbeVerdict, PresentVerdict>,
): never {
  throw postFence(input, {
    parkCode: verdict.state === "ambiguous" ? "ambiguous" : "unknown",
    message: `${input.commitContract.id} clicked, but ${completion.verify.taskId} reports ${verdict.state}; `
      + "the landing state is indeterminate and needs the operator",
    code: verdict.state === "absent"
      ? "post-click-verifier-absent"
      : verdict.state === "ambiguous" ? "post-click-verifier-ambiguous" : "post-click-verifier-unknown",
    kind: "probe",
    evidence: verdict,
  });
}

function projectVerifiedEffect(
  input: ProofCapture, completion: ReadbackCompletion, verdict: PresentVerdict, claimedProof: JsonValue,
) {
  const { commitContract } = input;
  try {
    const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
    const proof = completion.proofSchema.parse(proofRaw);
    requireMatchingProof(input, proof, input.intent);
    const proofValue = JsonValueSchema.parse(proof);
    const identity = (value: JsonValue): string => canonicalJsonStringify(completion.effectIdentity === undefined
      ? value : Reflect.apply(completion.effectIdentity, undefined, [value]));
    if (identity(claimedProof) !== identity(proofValue)) {
      throw postFence(input, {
        parkCode: "unknown",
        message: `${commitContract.id} callback and verifier receipts disagree`,
        code: "post-click-verifier-unknown",
        kind: "proof",
        evidence: { callback: claimedProof, verifier: proofValue },
      });
    }
    const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
    return { proofValue, outputValue: JsonValueSchema.parse(commitContract.output.parse(outputRaw)) };
  } catch (error) {
    if (error instanceof PostFenceWriteFailure) throw error;
    throw postFence(input, {
      parkCode: "unknown",
      message: `${commitContract.id} verify read returned present, but its proof or reconstructed output failed validation`,
      code: "post-click-present-proof-schema-failure",
      kind: "exception",
      evidence: error,
      cause: error,
    });
  }
}

async function captureProof(deps: BoundedTaskDeps, services: VerificationServices, input: ProofCapture) {
  const { commitContract } = input;
  const completion = commitContract.writeSafety.completion;
  const outputValue = prepareOutput(input);
  if (completion.kind === "receipt") return { proofValue: callbackProof(input, completion, outputValue), outputValue };
  if (completion.kind === "upload-verify" && completion.unverifiableByPage !== undefined) {
    throw postFence(input, {
      parkCode: "operator-required",
      message: `${commitContract.id} clicked; this target is reviewed unverifiable-by-page `
        + `(${completion.unverifiableByPage.reason}) and always parks for manual confirmation`,
      code: "manual-confirmation-required",
      kind: "authority-row",
      evidence: { reason: completion.unverifiableByPage.reason },
    });
  }
  const verdict = await readSavedEffect(deps, services, input, completion);
  if (verdict.state !== "present") return refuseUnproved(input, completion, verdict);
  const claimedProof = callbackProof(input, completion, outputValue);
  return projectVerifiedEffect(input, completion, verdict, claimedProof);
}

export async function verifySavedEffect(deps: BoundedTaskDeps, services: VerificationServices, input: VerificationInput) {
  const { context, commitContract, intent, envelope, diagnosticFailure, captureFailure } = input;
  const failureInput = { run: context.run, intent };
  const captured = await runMandatorySavedVerification({
    ...(diagnosticFailure === undefined ? {} : { diagnosticFailure: diagnosticFailure.error }),
    diagnosticIsProgramFailure: containsSchemaFailure,
    reportDeliveryFailure: () => services.steps.reportDiagnosticFailure(context),
    verifySavedEffect: () => captureProof(deps, services, input),
    onProgramFailure: error => { throw postFenceTaskFailure(failureInput,
      `${commitContract.id} post-settlement observation failed schema validation after saved-effect verification`,
      "post-fence-commit-and-observation-exception",
      error,
    ); },
  });
  if (captureFailure !== undefined) {
    throw postFenceTaskFailure(failureInput,
      `${commitContract.id} required post-submit screenshot failed after saved-effect verification`,
      "post-fence-session-exception",
      captureFailure.error,
    );
  }
  if (!isFreshOccurrenceProof(intent, envelope, {
    schemaHash: deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output"), value: captured.proofValue,
  })) {
    throw new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      intentVersion: intent.version, parkCode: "unknown", message: "new occurrence has only its earlier receipt; completion is unknown",
      authorityReason: authorityReason(context.run, "post-click-verifier-unknown", "proof", captured.proofValue) });
  }
  if (commitContract.writeSafety.completion.kind !== "receipt") {
    try { context.onSavedEffectVerified?.({ proofDigest: sha256Hex(canonicalJsonStringify(captured.proofValue)) }); }
    catch { services.steps.reportDiagnosticFailure(context); }
  }
  return captured;
}
