import type { RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import { RunRecordSchema } from "../../../../models/run/record.js";
import { writeProofEffect, observedWithoutWrite, RepeatOccurrenceSchema, repeatEvidenceDigest, repeatOccurrenceKey, repeatProofDigest } from "../../../../models/run/rerun.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { containsDryRunSample } from "../../../../models/workflow/dry-run.js";
import { hasProtectedTransactionInput, retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { IsoInstantSchema, type BrowserSystemId, type IsoInstant } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { SAVED_BUILD_CHANGED_MESSAGE } from "../../../../rules/write-safety/parked-resolution.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema, WriteIntentRecordSchema, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { readRunCheckpoint } from "../../../storage/sqlite/run-continuation.js";
import { currentBuildId } from "../../build-id.js";
import { RunCancellationRequestedError } from "../../execution/run-execution-outcome.js";
import { refuseCompetingSave, refuseStoredAbsence } from "./open-subject-write.js";
import { requestedParkedWriteRecheck, readEarlierSave, unresolvedSaveRefusal, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import { decideDurableIntent } from "../../policies/durable-intent.js";
import type { recoverOwnIntent } from "./inline-write-recovery.js";
import { validateSettledCheckpoint, type createSettledWriteReuse } from "./settled-write-reuse.js";
import { parseMatchingProof, type createTransactionProbe } from "./transaction-probe.js";
import { requireEarlierSavesSettled, settleProvedAbsence, type WriteSequencerDependencies } from "./write-sequencer-ports.js";
import type { createWriteSettlement } from "./write-settlement.js";

type AdmissionDeps = Pick<WriteSequencerDependencies, "authority" | "clock" | "ids" | "lifecycle">;
type AdmissionPorts = Readonly<{
  systemOf: (taskId: string) => BrowserSystemId;
  recoverOwnIntent: (input: Parameters<typeof recoverOwnIntent>[2]) => ReturnType<typeof recoverOwnIntent>;
  settledWriteReuse: ReturnType<typeof createSettledWriteReuse>;
  probe: Pick<ReturnType<typeof createTransactionProbe>, "readPrewriteProbe">;
  settlement: Pick<ReturnType<typeof createWriteSettlement>, "settleAlreadyPresent">;
}>;

type CurrentPermanentKey = Readonly<{
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
  system: BrowserSystemId;
  key: string;
  protectedTransaction: boolean;
  runId: string;
}>;

type CompletedAdmission = Readonly<{ state: "completed"; outcome: unknown }>;
type PresentVerdict = Extract<Awaited<ReturnType<AdmissionPorts["probe"]["readPrewriteProbe"]>>, { state: "present" }>;

function completed(outcome: unknown): CompletedAdmission {
  return { state: "completed", outcome };
}

export function requireCurrentPermanentKey(deps: Pick<AdmissionDeps, "authority">, input: CurrentPermanentKey): void {
  const { commitContract, commitInput, system, key: currentKey, protectedTransaction, runId } = input;
  const retired = commitContract.writeSafety.idempotency.retiredKeys;
  if (retired === undefined) return;
  const seen = new Set<string>([currentKey]);
  for (const entry of retired) {
    const raw: unknown = Reflect.apply(entry.key, undefined, [commitInput]);
    const key = IdempotencyKeySchema.parse(raw);
    if (seen.has(key)) {
      throw new Error(
        `${commitContract.id} declares duplicate current/retired permanent key material; refusing an ambiguous permanent-key policy`,
      );
    }
    seen.add(key);
    const intent = readEarlierSave(commitContract.id, () => deps.authority.authority.writeIntents.findByPermanentKey(system, key));
    if (intent === undefined) continue;
    const digest = deriveIdempotencyKeyDigest(system, key);
    throw unresolvedSaveRefusal({ taskId: commitContract.id, runId }, [intent],
      `${commitContract.id} found immutable retired-key intent ${intent.writeIntentId} (${intent.status}) for `
      + `${idempotencyKeyDigestReference(digest, protectedTransaction)}; ${entry.reason}. Refusing before any probe, browser, fence, or click`,
    );
  }
}

function bindRealTransaction(context: WriteSequencerContext) {
  const run = RunRecordSchema.parse(context.run);
  const node = context.node;
  const commitContract = node.commit.uses;
  const prepareContract = node.prepare.uses;
  const envelope = run.envelope;

  if (context.dryRun) {
    throw new TaskError(
      commitContract.id,
      "capability-unavailable",
      `transaction node "${node.id}" was asked for a dry run, and this is the arm that FENCES AND `
      + "CLICKS; the sequencer never substitutes a real write for a preview. The interpreter's "
      + "preview arm calls executeDryRun (zero intent, zero fence, zero commit). Reaching "
      + "here with dryRun means a caller routed a preview into the commit path.",
    );
  }
  if (envelope.dryRun) {
    throw new TaskError(commitContract.id, "capability-unavailable",
      `run ${envelope.runId} was enqueued as a dry run; transaction node "${node.id}" refuses to fence or `
      + "click a real external write for it, whatever the caller passed — use executeDryRun");
  }

  if (context.previewBinding !== undefined || context.scope.dryRun !== undefined) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Dry-run samples cannot authorize a real submission.");
  }

  const commitInput: unknown = commitContract.input.parse(node.commit.bind(context.scope));
  const prepareInput: unknown = prepareContract.input.parse(node.prepare.bind(context.scope));
  if (containsDryRunSample(commitInput) || containsDryRunSample(prepareInput)) {
    throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Dry-run samples cannot authorize a real submission.");
  }
  return { context, run, node, commitContract, prepareContract, envelope, commitInput, prepareInput };
}

type RealTransaction = ReturnType<typeof bindRealTransaction>;

function parkedResolution(deps: AdmissionDeps, { run, node, commitContract }: RealTransaction) {
  const recheck = requestedParkedWriteRecheck(deps.authority.authority, run, node);
  return { recheck, savedAnswer: recheck?.savedAnswer,
    absenceOperator: recheck?.command.type === "resolve-write-absent" ? recheck.command.requestedBy : undefined,
    payPathRecheck: commitContract.id === "ucpath/submit-paypath-work-study" && recheck?.command.type === "recheck-write" };
}

function readAdmission(deps: AdmissionDeps, input: RealTransaction) {
  const { node, commitContract, envelope } = input;
  const storedCheckpoint = readEarlierSave(commitContract.id, () => readRunCheckpoint(deps.authority.authority, envelope, String(node.id)));
  const sourceBound = envelope.continuation !== undefined && storedCheckpoint !== undefined && storedCheckpoint.runId !== envelope.runId
    ? undefined : envelope.sourceBound;
  const replaysCommittedOutcome = storedCheckpoint !== undefined && (sourceBound === undefined || storedCheckpoint.runId === envelope.runId);
  const resolution = parkedResolution(deps, input);
  const { payPathRecheck, absenceOperator, savedAnswer } = resolution;
  if (!payPathRecheck && absenceOperator === undefined && !replaysCommittedOutcome && envelope.buildId !== currentBuildId()) {
    throw new TaskError(commitContract.id, "WRITE_BUILD_CHANGED",
      savedAnswer === true ? SAVED_BUILD_CHANGED_MESSAGE
        : "Relay was updated after this run was approved. Retry the run to approve its write under this version.");
  }
  return { ...input, sourceBound, replay: replaysCommittedOutcome ? storedCheckpoint : undefined, ...resolution };
}

type Admission = ReturnType<typeof readAdmission>;

type ReplayBinding = Pick<Admission, "node" | "commitContract" | "commitInput" | "sourceBound" | "run" | "envelope">;
type ReplayDeps = Parameters<typeof validateSettledCheckpoint>[0];

function derivePermanentWriteKey(ports: Pick<AdmissionPorts, "systemOf">, input: ReplayBinding) {
  const { node, commitContract, commitInput, sourceBound, run } = input;
  const system = ports.systemOf(commitContract.id);
  const keyRaw: unknown = Reflect.apply(commitContract.writeSafety.idempotency.key, undefined, [commitInput]);
  const naturalKey = IdempotencyKeySchema.parse(keyRaw);
  const businessKeyDigest = deriveIdempotencyKeyDigest(system, naturalKey);
  const repeatBindings = sourceBound?.protectedBindings ?? retainedRunProtectedBindings(run);
  const consent = sourceBound?.warnings.filter((warning) => warning.nodeId === node.id
    && warning.taskId === commitContract.id && warning.system === system && warning.businessKeyDigest === businessKeyDigest);
  const occurrence = sourceBound === undefined || consent === undefined || consent.length === 0 ? undefined
    : RepeatOccurrenceSchema.parse({ ...consent[0], confirmationCommandId: sourceBound.confirmationCommandId,
      sourceRunId: sourceBound.source.runId, sourceVersion: sourceBound.source.expectedVersion,
      warningDigest: sourceBound.warningDigest,
      ...(repeatBindings.length === 0 ? {} : { protectedBindings: repeatBindings }),
      baselineEvidence: consent.map(({ writeIntentId, evidenceDigest }) => ({ writeIntentId, evidenceDigest })) });
  if (occurrence !== undefined) {
    if (commitContract.writeSafety.idempotency.repeat === "forbidden") {
      throw new TaskError(commitContract.id, "capability-unavailable", "Rerun cannot repeat a one-time transaction. Check the original receipt.");
    }
    if (sourceBound?.acknowledgment !== sourceBound?.warningDigest) {
      throw new Error("confirmation-required: repeat acknowledgment is missing or stale");
    }
  }
  const key = occurrence === undefined ? naturalKey
    : IdempotencyKeySchema.parse(repeatOccurrenceKey(businessKeyDigest, occurrence.confirmationCommandId, String(node.id)));
  const keyDigest = deriveIdempotencyKeyDigest(system, key);
  return { system, naturalKey, businessKeyDigest, repeatBindings, consent, occurrence, key, keyDigest };
}

type PermanentWriteKey = ReturnType<typeof derivePermanentWriteKey>;

function assertOccurrenceConsent(deps: ReplayDeps, input: ReplayBinding, identity: PermanentWriteKey): void {
  const { sourceBound, envelope } = input;
  const { system, businessKeyDigest, key, consent, repeatBindings } = identity;
  const siblings = readEarlierSave(input.commitContract.id, () => deps.authority.authority.writeIntents.listByBusinessKey(system, businessKeyDigest));
  const unresolved = siblings.filter((intent) => intent.idempotencyKey !== key && intent.status !== "committed" && intent.status !== "observed-present");
  if (unresolved.length > 0) {
    throw unresolvedSaveRefusal({ taskId: input.commitContract.id, runId: envelope.runId }, unresolved, "business key has an unresolved write occurrence");
  }
  if (sourceBound !== undefined) {
    for (const intent of siblings) {
      if (intent.idempotencyKey === key && "runId" in intent && intent.runId === envelope.runId) continue;
      if (intent.status !== "committed" && intent.status !== "observed-present") continue;
      if (observedWithoutWrite(input.commitContract, input.commitInput, intent)) continue;
      if (!consent?.some((warning) => warning.writeIntentId === intent.writeIntentId
        && warning.evidenceDigest === repeatEvidenceDigest(intent, repeatBindings))) {
        throw new Error("confirmation-required: fresh transaction facts require renewed warning acknowledgment");
      }
    }
  }
}

function refuseBlockingIntent(
  input: Admission, identity: PermanentWriteKey, decision: ReturnType<typeof decideDurableIntent<WriteIntentRecord>>,
) {
  const { context } = input;
  const { keyDigest } = identity;
  if (decision.kind === "refuse-foreign") {
    const existing = decision.record;
    throw unresolvedSaveRefusal({ taskId: input.commitContract.id, runId: input.envelope.runId }, [existing],
      `another run (${existing.runId} attempt ${String(existing.runAttempt)}) is mid-submit for `
      + `${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} — refusing to double-fence`,
    );
  }
  if (decision.kind === "refuse-parked") {
    const existing = decision.record;
    throw unresolvedSaveRefusal({ taskId: input.commitContract.id, runId: input.envelope.runId }, [existing],
      `write intent ${existing.writeIntentId} for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} is parked (`
      + `${existing.parkedCode}); stored detail is retained only in authority. `
      + "only the typed operator resolutions may release it",
    );
  }
  return decision;
}

export function validateReviewWrite(
  authority: ReplayDeps["authority"], systemOf: AdmissionPorts["systemOf"], context: WriteSequencerContext,
  stored: RunCheckpointRecord,
): void {
  const bound = bindRealTransaction(context);
  const { envelope, commitContract, commitInput } = bound;
  if (stored.runId !== envelope.runId || stored.nodeId !== context.node.id) throw new Error("Reference review checkpoint owner changed");
  const input = { ...bound, sourceBound: envelope.sourceBound };
  const identity = derivePermanentWriteKey({ systemOf }, input);
  assertOccurrenceConsent({ authority }, input, identity);
  validateSettledCheckpoint({ authority }, { context, commitContract, commitInput, stored, envelope, ...identity });
}

function requireNoDriftedUnresolvedAttempt(deps: AdmissionDeps, input: Admission, keyDigest: string) {
  const { envelope, node } = input;
  const path = `${envelope.traceId}/${node.id}/prepare`;
  const drifted = readEarlierSave(input.commitContract.id, () => deps.authority.authority.writeIntents.listByRun(envelope.runId)).some(intent =>
    (intent.status === "attempting" || intent.status === "parked") && intent.runAttempt === envelope.attempt
    && intent.bindingProof.afterPrepareSpanPath === path && intent.idempotencyKeyDigest !== keyDigest);
  if (drifted) throw new Error("The transaction target changed after its original attempt. Resolve the existing write before continuing.");
}

async function decideExistingWrite(deps: AdmissionDeps, ports: AdmissionPorts, input: Admission, identity: PermanentWriteKey) {
  const { context, commitContract, commitInput, prepareInput, envelope, recheck, savedAnswer, absenceOperator } = input;
  const { system, key, keyDigest } = identity;
  const durable = readEarlierSave(commitContract.id, () => deps.authority.authority.writeIntents.findByPermanentKey(system, key));
  refuseStoredAbsence(input, durable);
  if (recheck !== undefined) {
    if (durable?.status !== "parked" || durable.writeIntentId !== recheck.intent.writeIntentId || durable.version !== recheck.intent.version) {
      throw new Error("parked-write-recheck-intent-changed");
    }
    const recovery = await ports.recoverOwnIntent({
      context, commitContract, commitInput, intent: durable, recheckKeyDigest: keyDigest, savedAnswer,
      ...(absenceOperator === undefined ? {} : { absenceOperator, prepareInput }),
    });
    if (recovery.disposition !== "retry-after-read") return completed(recovery);
    const { absence, probeCompletedAt } = recovery;
    if (deps.lifecycle.stopBeforeWrite({ runId: envelope.runId, claim: context.claim,
      beforeStop: () => { settleProvedAbsence(deps, context, absence); } })) throw new RunCancellationRequestedError("cancelled");
    requireEarlierSavesSettled(deps.authority.authority, context);
    return { state: "ready" as const, durable, resolvedProbeAt: probeCompletedAt, absence, generation: durable.generation + 1, expectedVersion: durable.version + 1 };
  }
  const decision = refuseBlockingIntent(input, identity, decideDurableIntent(durable, { runId: envelope.runId, runAttempt: envelope.attempt }));
  if (decision.kind === "reuse") {
    return completed(await ports.settledWriteReuse.reuseDurableIntent({ context, commitContract, commitInput, durable: decision.record }));
  }
  if (decision.kind === "recover-own") {
    return completed(await ports.recoverOwnIntent({ context, commitContract, commitInput, intent: decision.record }));
  }
  return { state: "ready" as const, durable, resolvedProbeAt: undefined, absence: undefined, generation: decision.generation, expectedVersion: decision.expectedVersion };
}

type ReadyWrite = Exclude<Awaited<ReturnType<typeof decideExistingWrite>>, CompletedAdmission>;

function assertProbeRepeatEvidence(input: Admission, identity: PermanentWriteKey, verdict: PresentVerdict): void {
  const { commitContract } = input;
  const { repeatBindings, consent } = identity;
  const completion = commitContract.writeSafety.completion;
  const proof = parseMatchingProof(input, Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]));
  const evidenceDigest = repeatProofDigest({ schemaHash: deriveSchemaHash(completion.proofSchema, "output"),
    value: JsonValueSchema.parse(proof) }, repeatBindings);
  if (!consent?.some((warning) => warning.evidenceDigest === evidenceDigest)) {
    throw new Error("confirmation-required: live completion evidence changed");
  }
}

function buildObservedPresent(
  deps: AdmissionDeps, input: Admission, identity: PermanentWriteKey,
  found: Readonly<{ now: IsoInstant; proof: unknown }>,
): WriteIntentRecord {
  const { context, envelope, commitContract } = input;
  const { system, key, keyDigest } = identity;
  const { now, proof } = found;
  const completion = commitContract.writeSafety.completion;
  return WriteIntentRecordSchema.parse({
    writeIntentId: deps.ids.uuid(),
    workflowId: context.descriptor.id,
    itemId: envelope.itemId,
    taskId: commitContract.id,
    system,
    idempotencyKey: key,
    idempotencyKeyDigest: keyDigest,
    generation: 1,
    status: "observed-present",
    observedProof: {
      schemaHash: deriveSchemaHash(completion.proofSchema, "output"),
      value: JsonValueSchema.parse(proof),
    },
    observedAt: now,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
}

function settleAlreadyDiscovered(
  deps: AdmissionDeps, ports: AdmissionPorts, state: Readonly<{ input: Admission; identity: PermanentWriteKey; durable: WriteIntentRecord | undefined }>,
  verdict: PresentVerdict,
) {
  const { input, identity, durable } = state;
  const { context, commitContract, commitInput, sourceBound } = input;
  const { keyDigest } = identity;
  const completion = commitContract.writeSafety.completion;
  const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
  const proof = parseMatchingProof(input, proofRaw);
  if (sourceBound !== undefined && writeProofEffect(commitContract, commitInput, proof) !== "no-write") throw new Error("confirmation-required: a newly discovered completed transaction requires acknowledgment");
  if (durable !== undefined) {
    throw new Error(
      `live probe found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} present, but its permanent intent `
      + `${durable.writeIntentId} is `
      + `${durable.status}; a settled-absent key that now reads present needs the operator, not a guess`,
    );
  }
  const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
  const outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
  const now = IsoInstantSchema.parse(deps.clock.now().toISOString());
  const observedPresentRecord = buildObservedPresent(deps, input, identity, { now, proof });
  return ports.settlement.settleAlreadyPresent({
    context,
    commitContract,
    proofSource: "live-probe",
    proofValue: JsonValueSchema.parse(proof),
    outputValue,
    recordObservedPresent: observedPresentRecord,
  });
}

async function admitStaging(
  deps: AdmissionDeps, ports: AdmissionPorts, input: Admission,
  prepared: Readonly<{ identity: PermanentWriteKey; ready: ReadyWrite }>,
) {
  const { context, node, commitContract, commitInput, envelope, sourceBound } = input;
  const { identity, ready } = prepared;
  const { keyDigest, businessKeyDigest, occurrence } = identity;
  const { durable, resolvedProbeAt } = ready;
  const mustProbe = sourceBound !== undefined || node.probePolicy === "always" || durable !== undefined || envelope.attempt > 1;
  if (mustProbe && resolvedProbeAt === undefined) {
    const verdict = await ports.probe.readPrewriteProbe({ context, commitContract, commitInput, keyDigest, businessKeyDigest });
    if (verdict.state === "present") {
      if (occurrence === undefined) return completed(await settleAlreadyDiscovered(deps, ports, { input, identity, durable }, verdict));
      assertProbeRepeatEvidence(input, identity, verdict);
    }
  }
  const probeDeadline = (resolvedProbeAt ?? deps.clock.monotonicMs()) + node.probeToFenceMaxMs;
  return { state: "staging" as const, input, identity, ready, probeDeadline };
}

export async function admitTransaction(deps: AdmissionDeps, ports: AdmissionPorts, context: WriteSequencerContext) {
  const input = readAdmission(deps, bindRealTransaction(context));
  const { commitContract, commitInput, envelope, recheck, savedAnswer, absenceOperator, payPathRecheck, replay } = input;
  if (recheck === undefined && replay === undefined) requireEarlierSavesSettled(deps.authority.authority, context);
  const identity = derivePermanentWriteKey(ports, input);
  const { system, key, keyDigest, naturalKey } = identity;
  if (recheck !== undefined && (payPathRecheck || recheck.intent.idempotencyKeyDigest !== keyDigest)) {
    return completed(await ports.recoverOwnIntent({ context, commitContract, commitInput, intent: recheck.intent, recheckKeyDigest: keyDigest,
      savedAnswer, ...(absenceOperator === undefined ? {} : { absenceOperator }) }));
  }
  requireNoDriftedUnresolvedAttempt(deps, input, keyDigest);
  if (replay === undefined && recheck === undefined) refuseCompetingSave(deps.authority.authority, { commitContract, commitInput, system, key, owner: envelope });
  assertOccurrenceConsent(deps, input, identity);
  if (replay !== undefined) {
    return completed(await ports.settledWriteReuse.replaySettledCheckpoint({
      context, commitContract, commitInput, stored: replay, envelope, system, key, keyDigest,
    }));
  }
  requireCurrentPermanentKey(deps, { commitContract, commitInput, system, key: naturalKey,
    protectedTransaction: hasProtectedTransactionInput(context.run), runId: envelope.runId });
  const ready = await decideExistingWrite(deps, ports, input, identity);
  if (ready.state === "completed") return ready;
  return admitStaging(deps, ports, input, { identity, ready });
}
