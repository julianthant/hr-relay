import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { ucpathPendingTransactionSetDigest } from "../../../../models/systems/ucpath/delete-pending-terminations.js";
import { UcpathPendingSweepSettlementProofSchema, UcpathPendingSweepTargetSchema } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { containsDryRunSample, DryRunSampleSchema } from "../../../../models/workflow/dry-run.js";
import { repeatEvidenceDigest, repeatProofDigest } from "../../../../models/run/rerun.js";
import { hasProtectedTransactionInput, retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { IsoInstantSchema, TraceIdSchema, type BrowserSystemId } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema, WriteSafetyAuthorityError, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { TransactionDryRunPreviewSchema, type DryRunProbeObservationSchema, type TransactionDryRunPreview } from "../../../../rules/write-safety/write-safety-primitives.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import type { AnyTask, BrowserDriver } from "../../../../workflow-kit/task.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import type { z } from "zod";
import { rethrowIfOwnerLost } from "../../../runs/lifecycle/run-record-service.js";
import { refuseOpenSubjectWrite } from "./open-subject-write.js";
import { readEarlierSave, unresolvedSaveRefusal, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { RuntimeProbeVerdict } from "../idempotency-probe.js";
import { parseMatchingProof, type createTransactionProbe, indeterminateProbeError } from "./transaction-probe.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import { authorityReason } from "./write-failure.js";
import { requireEarlierSavesSettled, type TransactionSessionHost, type WriteSequencerDependencies } from "./write-sequencer-ports.js";
import { observeStagedSubject, stageWritePage } from "./write-staging.js";

type PreviewDeps = Pick<WriteSequencerDependencies, "authority" | "clock" | "ids" | "log" | "scheduler" | "taskDeadlineMs">;
type PreviewServices = Readonly<{
  probe: Pick<ReturnType<typeof createTransactionProbe>, "runLiveProbe" | "requireCurrentPresence">;
  steps: Pick<ReturnType<typeof createTransactionTaskSteps>, "bufferTaskStep" | "preserveTaskFailure">;
  systemOf: (taskId: string) => BrowserSystemId;
  resolveInstance: (context: WriteSequencerContext, system: string) => string;
  requireTask: (taskId: string, role: string) => AnyTask;
  withPreviewDriver: TransactionSessionHost["withDriver"];
  requireCurrentPermanentKey: (input: Readonly<{
    commitContract: AnyCommitTaskContract;
    commitInput: unknown;
    system: BrowserSystemId;
    key: string;
    protectedTransaction: boolean;
    runId: string;
  }>) => void;
}>;

type ProbeObservation = z.input<typeof DryRunProbeObservationSchema>;
type PresentVerdict = Extract<RuntimeProbeVerdict, { state: "present" }>;
type AbsentVerdict = Extract<RuntimeProbeVerdict, { state: "absent" }>;
type SettledIntent = Extract<WriteIntentRecord, { status: "committed" | "observed-present" }>;

function previewNow(deps: Pick<PreviewDeps, "clock">) {
  return IsoInstantSchema.parse(deps.clock.now().toISOString());
}

function bindPreviewInput(context: WriteSequencerContext) {
  const node = context.node;
  const commitContract = node.commit.uses;
  const envelope = context.run.envelope;
  if (!context.dryRun || !envelope.dryRun) {
    throw new TaskError(commitContract.id, "capability-unavailable", "Preview requires an accepted dry-run envelope.");
  }
  if (node.dryRun !== "stop-after-prepare") {
    throw new TaskError(commitContract.id, "capability-unavailable",
      `transaction node "${node.id}" declares dryRun:"${node.dryRun}"; there is no preview arm to run`);
  }
  const commitInput: unknown = commitContract.input.parse(context.previewBinding?.commit ?? node.commit.bind(context.scope));
  const samples = DryRunSampleSchema.array().parse(context.previewBinding?.samples ?? []);
  const usesSamples = samples.length > 0;
  const ancestors = new Set<string>();
  const includeAncestors = (ids: readonly string[]): void => {
    for (const id of ids) {
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      const source = descriptorRuntimeNodes(context.descriptor).find(candidate => candidate.id === id);
      if (source === undefined) throw new Error("preview dependency is undeclared");
      includeAncestors(source.dependsOn);
    }
  };
  if (usesSamples) includeAncestors(node.dependsOn);
  if (samples.some(sample => !ancestors.has(sample.sourceNodeId)
    || !context.scope.dryRun?.transactions.some(step => step.nodeId === sample.sourceNodeId
      && step.preview.outcome.state === "would-prepare"))) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
  }
  if (!usesSamples && containsDryRunSample(commitInput)) throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
  return { context, node, commitContract, envelope, commitInput, samples, usesSamples };
}

type PreviewInput = ReturnType<typeof bindPreviewInput>;

function readPreviewState(deps: PreviewDeps, services: PreviewServices, input: PreviewInput) {
  const { context, node, commitContract, commitInput, envelope } = input;
  const completion = commitContract.writeSafety.completion;
  const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
  const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
  const system = services.systemOf(commitContract.id);
  const keyRaw: unknown = Reflect.apply(commitContract.writeSafety.idempotency.key, undefined, [commitInput]);
  const key = IdempotencyKeySchema.parse(keyRaw);
  const keyDigest = deriveIdempotencyKeyDigest(system, key);
  services.requireCurrentPermanentKey({ commitContract, commitInput, system, key, protectedTransaction: hasProtectedTransactionInput(context.run), runId: envelope.runId });
  refuseOpenSubjectWrite(deps.authority.authority, { commitContract, commitInput, system, key });
  const source = envelope.sourceBound;
  const repeatBindings = source?.protectedBindings ?? retainedRunProtectedBindings(context.run);
  const consent = source?.warnings.filter((warning) => warning.nodeId === node.id && warning.taskId === commitContract.id
    && warning.system === system && warning.businessKeyDigest === keyDigest);
  const siblings = readEarlierSave(commitContract.id, () => deps.authority.authority.writeIntents.listByBusinessKey(system, keyDigest));
  const unresolved = siblings.filter((intent) => intent.idempotencyKey !== key
    && intent.status !== "committed" && intent.status !== "observed-present");
  if (unresolved.length > 0) {
    throw unresolvedSaveRefusal({ taskId: commitContract.id, runId: envelope.runId }, unresolved, "business key has an unresolved write occurrence");
  }
  if (source !== undefined && siblings.some((intent) => (intent.status === "committed" || intent.status === "observed-present")
    && (source.acknowledgment !== source.warningDigest || !consent?.some((warning) => warning.writeIntentId === intent.writeIntentId
      && warning.evidenceDigest === repeatEvidenceDigest(intent, repeatBindings))))) {
    throw new Error("confirmation-required: preview completion evidence changed");
  }
  const durable = readEarlierSave(commitContract.id, () => deps.authority.authority.writeIntents.findByPermanentKey(system, key));
  return { ...input, completion, proofSchemaHash, outputSchemaHash, keyDigest, source, repeatBindings, consent, durable };
}

type PreviewState = ReturnType<typeof readPreviewState>;

function presentFromProof(
  state: PreviewState,
  proofRaw: unknown,
  durable?: SettledIntent,
): Readonly<{ proof: JsonValue; output: JsonValue }> {
  const { completion, commitContract } = state;
  const proof = parseMatchingProof(state, proofRaw, durable);
  const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
  return Object.freeze({
    proof: JsonValueSchema.parse(proof),
    output: JsonValueSchema.parse(commitContract.output.parse(outputRaw)),
  });
}

function presentFromProbe(
  state: PreviewState,
  verdict: PresentVerdict,
): Readonly<{ proof: JsonValue; output: JsonValue }> {
  return presentFromProof(state, Reflect.apply(state.completion.proofFromPresentProbe, undefined, [verdict]));
}

function refuseUnsafePreview(state: PreviewState): void {
  const { context, node, keyDigest, durable } = state;
  if (durable === undefined) return;
  if (state.source !== undefined && state.commitContract.writeSafety.matchesRetainedProof !== undefined
    && (durable.status === "committed" || durable.status === "observed-present")) {
    throw new TaskError(state.commitContract.id, "capability-unavailable", "Rerun cannot repeat a one-time transaction. Check the original receipt.");
  }
  if (durable.status === "attempting") {
    throw unresolvedSaveRefusal({ taskId: state.commitContract.id, runId: state.envelope.runId }, [durable],
      `preview of "${node.id}" found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} mid-submit under run `
      + `${durable.runId} attempt `
      + `${String(durable.runAttempt)}; a preview may not run recovery, and reporting a settlement `
      + "it did not observe would fabricate a settlement",
    );
  }
  if (durable.status === "parked") {
    throw unresolvedSaveRefusal({ taskId: state.commitContract.id, runId: state.envelope.runId }, [durable],
      `preview of "${node.id}" found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} parked `
      + `(${durable.parkedCode}); stored detail is retained only in authority. `
      + "only the typed operator resolutions may release it, so there is nothing to rehearse",
    );
  }
}

async function previewFromDurable(
  deps: PreviewDeps, services: PreviewServices, state: PreviewState, durable: SettledIntent,
): Promise<TransactionDryRunPreview> {
  const { context, node, commitContract, commitInput, proofSchemaHash, outputSchemaHash } = state;
  const stored = durable.status === "committed" ? durable.completionProof : durable.observedProof;
  if ((deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, stored.schemaHash, proofSchemaHash) ?? stored.schemaHash) !== proofSchemaHash) {
    throw new Error(
      `preview of "${node.id}": write intent ${durable.writeIntentId} retains proof bound to schema `
      + `${stored.schemaHash.slice(0, 12)}…, and ${commitContract.id} currently requires `
      + `${proofSchemaHash.slice(0, 12)}…; refusing to rehearse a drifted proof`,
    );
  }
  const settled = presentFromProof(state, stored.value, durable);
  await services.probe.requireCurrentPresence({ context, commitContract, commitInput, durable });
  return TransactionDryRunPreviewSchema.parse({
    kind: "transaction-dry-run-preview",
    nodeId: String(node.id),
    probe: {
      state: "durable-intent",
      status: durable.status,
      proof: { schemaHash: proofSchemaHash, value: settled.proof },
      output: { schemaHash: outputSchemaHash, value: settled.output },
    },
    outcome: { state: "already-present", proofSource: "durable-intent" },
    observedAt: previewNow(deps),
  });
}

async function readPreviewProbe(
  services: PreviewServices, state: PreviewState,
): Promise<PresentVerdict | AbsentVerdict> {
  const { context, commitContract, commitInput, keyDigest } = state;
  let verdict: RuntimeProbeVerdict;
  try {
    verdict = await services.probe.runLiveProbe({ context, commitContract, commitInput });
  } catch (error) {
    rethrowIfOwnerLost(error);
    throw new WriteSafetyAuthorityError(
      `preview probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} failed; `
        + "the preview refuses because the real run could not prove a safe target state",
      authorityReason(context.run, "preview-probe-exception", "exception", error),
      error,
    );
  }
  if (verdict.state === "ambiguous" || verdict.state === "unknown") {
    const detail = verdict.state === "ambiguous"
      ? `found ${String(verdict.matches)} matches`
      : "is indeterminate";
    throw indeterminateProbeError(verdict, new WriteSafetyAuthorityError(
      `preview probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} ${detail}; `
      + "the real run would refuse to "
      + "fence or click here, so the preview refuses too rather than staging a page it could not use",
      authorityReason(context.run,
        verdict.state === "ambiguous" ? "preview-probe-ambiguous" : "preview-probe-unknown",
        "probe",
        verdict,
      ),
    ));
  }
  return verdict;
}

function previewExistingEffect(deps: PreviewDeps, state: PreviewState, verdict: PresentVerdict): TransactionDryRunPreview {
  const { context, node, durable, keyDigest, proofSchemaHash, outputSchemaHash } = state;
  if (durable !== undefined) {
    throw new Error(
      `preview probe found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} present, but its permanent intent `
      + `${durable.writeIntentId} is `
      + `${durable.status}; a settled-absent key that now reads present needs the operator, not a guess`,
    );
  }
  const settled = presentFromProbe(state, verdict);
  return TransactionDryRunPreviewSchema.parse({
    kind: "transaction-dry-run-preview",
    nodeId: String(node.id),
    probe: {
      state: "present",
      proof: { schemaHash: proofSchemaHash, value: settled.proof },
      output: { schemaHash: outputSchemaHash, value: settled.output },
    },
    outcome: { state: "already-present", proofSource: "live-probe" },
    observedAt: previewNow(deps),
  });
}

function emptySweepAfterCorrection(state: PreviewState, verdict: PresentVerdict) {
  if (state.commitContract.id !== "ucpath/delete-pending-terminations" || state.source?.source.failureCorrection === undefined
    || state.source.warnings.length !== 0 || state.durable !== undefined) return false;
  const { emplId, observedSet } = UcpathPendingSweepTargetSchema.parse(state.commitInput);
  const proof = UcpathPendingSweepSettlementProofSchema.parse(verdict.proof);
  return observedSet.eligible.length === 0 && observedSet.protected.length === 0 && proof.emplId === emplId
    && proof.scannedRowCount === 0 && proof.selectedTransactionIds === "none" && proof.protectedTransactionIds === "none"
    && proof.setDigest === ucpathPendingTransactionSetDigest(observedSet);
}

function previewRepeatEffect(state: PreviewState, verdict: PresentVerdict, source: NonNullable<PreviewState["source"]>): ProbeObservation {
  const { consent, repeatBindings, proofSchemaHash, outputSchemaHash } = state;
  const settled = presentFromProbe(state, verdict);
  const proof = { schemaHash: proofSchemaHash, value: settled.proof };
  if (source.acknowledgment !== source.warningDigest
    || !consent?.some((warning) => warning.evidenceDigest === repeatProofDigest(proof, repeatBindings))) {
    throw new Error("confirmation-required: preview found unacknowledged completion evidence");
  }
  return { state: "present", proof, output: { schemaHash: outputSchemaHash, value: settled.output } };
}

function previewAbsence(state: PreviewState, verdict: AbsentVerdict): ProbeObservation {
  const { context, keyDigest } = state;
  if (verdict.evidence.idempotencyKeyDigest !== keyDigest) {
    throw new WriteSafetyAuthorityError(
      `preview probe absent evidence does not match ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))}; `
      + "refusing to treat foreign evidence as absence",
      authorityReason(context.run, "preview-probe-foreign-absence", "probe", verdict),
    );
  }
  return { state: "absent", evidence: verdict.evidence };
}

type PreviewSubjectInput = Readonly<{
  context: WriteSequencerContext;
  commitInput: unknown;
  commitContract: AnyCommitTaskContract;
  driver: BrowserDriver;
  stagedPageState: string;
}>;

async function observePreviewSubject(deps: PreviewDeps, input: PreviewSubjectInput) {
  const { context, commitInput, commitContract, driver, stagedPageState } = input;
  const node = context.node;
  const subjectSpec = commitContract.subject;
  type PreviewOutcome = z.input<typeof TransactionDryRunPreviewSchema>["outcome"];
  let subject: Extract<PreviewOutcome, { state: "would-prepare" }>["subject"];
  if (subjectSpec.kind === "none") {
    subject = { state: "unscoped", reviewedReasonId: subjectSpec.reviewedReasonId ?? "unscoped" };
  } else {
    try {
      const proof = await observeStagedSubject(deps, {
        driver,
        subject: subjectSpec,
        commitContract,
        commitInput,
        context,
        leaseId: deps.ids.uuid(),
        stagedPageState,
        afterPrepareSpanPath: `${TraceIdSchema.parse(context.run.envelope.traceId)}/${String(node.id)}/prepare`,
      });
      if (proof.kind !== "subject-match") throw new Error("person subject produced a non-subject proof");
      subject = { state: "match", evidence: proof.expected };
    } catch (error) {
      rethrowIfOwnerLost(error);
      throw new Error(
        `dry-run subject observation for "${node.id}" did not match; the real write would refuse to fence: `
        + `${error instanceof Error ? error.message : "non-Error"}`,
        { cause: error },
      );
    }
  }
  return subject;
}

function stagePreview(deps: PreviewDeps, services: PreviewServices, input: PreviewInput, probe: ProbeObservation) {
  const { context, node, commitContract, commitInput, envelope, samples, usesSamples } = input;
  const prepareContract = node.prepare.uses;
  const prepareTask = services.requireTask(prepareContract.id, "prepare");
  const commitTask = services.requireTask(commitContract.id, "commit");
  const need = commitTask.impl.sessions[0];
  if (need === undefined) throw new Error(`${commitContract.id} declares no transaction session need`);
  const instance = services.resolveInstance(context, need.system);
  return services.withPreviewDriver(need, instance, context.signal, { operation: async (driver, captureScreenshot) => {
    const prepareInput: unknown = prepareContract.input.parse(context.previewBinding?.prepare ?? node.prepare.bind(context.scope));
    if (!usesSamples && containsDryRunSample(prepareInput)) throw new TaskError(prepareContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
    const { prepareOutput, stagedPageState } = await stageWritePage(deps, services.steps, {
      context, driver, signal: context.signal, prepareTask, prepareInput, prepareContract,
      captureInTask: () => captureScreenshot(),
    });
    const observedAt = previewNow(deps);
    const subject = await observePreviewSubject(deps, { context, commitInput, commitContract, driver, stagedPageState });
    await captureScreenshot();
    return TransactionDryRunPreviewSchema.parse({
      kind: "transaction-dry-run-preview",
      nodeId: String(node.id),
      probe,
      outcome: {
        state: "would-prepare",
        prepare: {
          schemaHash: deriveSchemaHash(prepareContract.output, "output"),
          value: JsonValueSchema.parse(prepareOutput),
        },
        subject,
      },
      observedAt,
    });
  }, screenshotOwner: { taskId: prepareContract.id, nodeId: String(node.id), attempt: envelope.attempt, log: context.captureLog ?? deps.log,
    ...(samples.length === 0 ? {} : { sampleLabels: samples.map(sample => `${sample.label}: ${sample.field} = ${JSON.stringify(sample.value)}`) }),
  } });
}

export async function executeTransactionPreview(
  deps: PreviewDeps, services: PreviewServices, context: WriteSequencerContext,
): Promise<TransactionDryRunPreview> {
  const input = bindPreviewInput(context);
  requireEarlierSavesSettled(deps.authority.authority, context);
  const state = readPreviewState(deps, services, input);
  const { source, durable, usesSamples, node, envelope } = state;
  refuseUnsafePreview(state);
  if (source === undefined && (durable?.status === "committed" || durable?.status === "observed-present")) {
    return previewFromDurable(deps, services, state, durable);
  }
  const mustProbe = !usesSamples && (source !== undefined || node.probePolicy === "always"
    || durable !== undefined || envelope.attempt > 1);
  if (!mustProbe) {
    const reason = usesSamples ? "preview-only-sample" : "policy-retries-and-recovery-only";
    return stagePreview(deps, services, input, { state: "not-required", reason });
  }
  const verdict = await readPreviewProbe(services, state);
  if (verdict.state === "absent") return stagePreview(deps, services, input, previewAbsence(state, verdict));
  if (source === undefined || emptySweepAfterCorrection(state, verdict)) return previewExistingEffect(deps, state, verdict);
  return stagePreview(deps, services, input, previewRepeatEffect(state, verdict, source));
}
