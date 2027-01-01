import type { RecoveryActivity } from "../../../models/run/recovery-activity.js";
import { containsDryRunSample } from "../../../models/workflow/dry-run.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { confirmsSavedWrite, isFreshParkedWriteAbsence, savedAnswerFenceRefusal } from "../../../rules/write-safety/parked-resolution.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { answerActivityId, answerEndId, cancelledSave, pendingCancelledAnswer, saveDigest } from "../../storage/sqlite/cancelled-save.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { cancelledAnswerAudit } from "../../runs/commands/command-kernel.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import { verifyCancelledInputs } from "./cancelled-save-inputs.js";
import { isFreshOccurrenceProof } from "../gates/repeat-proof.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { endCancelledSaveRead, readRecoveryProbe, RecoveryActivityError, type RecoveryReadInput, type RuntimeProbeVerdict } from "./recovery-activity.js";
import { rebuildCommitInput, rebuildPrepareInput, requireWriteResolutionBinding, WriteCommitInputRebuildError } from "./write-resolution-binding.js";
import { cancelledSaveProof } from "./write-sequencer.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";

function liveAnswer(repositories: AuthorityRepositories, run: RunRecord, before: WriteIntentRecord, now: string) {
  return pendingCancelledAnswer({ repositories, auditFor: cancelledAnswerAudit }, run, before, now);
}

type Pending = NonNullable<ReturnType<typeof liveAnswer>>;
type Read = Pick<RecoveryReadInput, "probe" | "sessions" | "signal" | "configureRun"> & {
  database: AuthorityDatabase;
  gateSources?: GateSourceRuntime;
  descriptor: AnyWorkflowDescriptor;
  workerId: NonNullable<RecoveryActivity["cancelledSave"]>["workerId"];
  ids: IdFactory;
  assertCurrent(): void;
};

export function nextCancelledAnswer(database: AuthorityDatabase, workflow: string, now: string) {
  const repositories = database.authority;
  for (const intent of repositories.writeIntents.listUnresolved()) {
    if (intent.status !== "parked") continue;
    const run = repositories.runs.get(intent.runId);
    if (run === undefined || cancelledSave(repositories, run) === undefined) continue;
    if (!authenticateDescendantHome(repositories, run, workflow)) continue;
    try {
      const answer = liveAnswer(repositories, run, intent, now);
      if (answer !== undefined && repositories.timelineEvents.get(answerActivityId(answer.command.commandId)) === undefined) return answer;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("cancelled-save-")
        || error.message === "cancelled-save-duplicate-claim") throw error;
    }
  }
}

function bindAnswer({ database, descriptor }: Read, answer: Pending) {
  const { intent, run, command, recheck } = answer;
  const repositories = database.authority;
  const saved = confirmsSavedWrite(command);
  const absent = command.type === "resolve-write-absent";
  const arm = saved ? "operator-confirmed-saved" : absent ? "operator-confirmed-absent" : "recheck";
  const { node, binding } = requireWriteResolutionBinding({ repositories, descriptor, intent, run, arm });
  const commitContract = node.commit.uses;
  const { writeSafety } = commitContract;
  const refusesAbsence = () => node.onAbsence === "stay-parked" || writeSafety.idempotency.recoveryAbsence.kind === "unprovable";
  if (node.id !== recheck.nodeId || binding.state !== "identical" || intent.taskId !== commitContract.id
    || absent && refusesAbsence()
    || saved && savedAnswerFenceRefusal({ writeSafety, intent, probePolicy: node.probePolicy, sourceBound: run.envelope.sourceBound !== undefined }) !== undefined) {
    throw new Error("cancelled-save-proof-unavailable");
  }
  const commitInput = rebuildCommitInput(repositories, descriptor, node, { run, intent, arm, originalAttempt: true });
  const prepareInput = absent ? rebuildPrepareInput(repositories, descriptor, node, { run, intent }) : undefined;
  if (containsDryRunSample(commitInput) || absent && containsDryRunSample(prepareInput)) throw new Error("cancelled-save-sample");
  return { ...answer, saved, absent, node, commitInput, commitContract, prepareInput };
}

type Bound = ReturnType<typeof bindAnswer>;

function presentProof(input: Read, bound: Bound, verdict: Extract<RuntimeProbeVerdict, { state: "present" }>, confirmedAt: string) {
  const { commitContract, commitInput, intent, run, node, saved, recheck } = bound;
  if (!saved) return;
  const { completion, attemptAttribution, savedRecovery } = commitContract.writeSafety;
  const proof = cancelledSaveProof.parse(bound, verdict, intent);
  const attempt = { writeAttemptId: intent.currentAttemptId, generation: intent.generation, fencedAt: intent.fencedAt, bindingProofDigest: intent.bindingProofDigest };
  const attributed = attemptAttribution !== undefined && Reflect.apply(attemptAttribution, undefined, [{ input: commitInput, proof, attempt }]) === true;
  if (attemptAttribution !== undefined && !attributed) return;
  const exact = recheck.transactionId !== undefined;
  const matches = () => typeof proof === "object" && proof !== null && Reflect.get(proof, "transactionId") === recheck.transactionId;
  if (exact && !matches()) return;
  if (!exact && !attributed && savedRecovery === undefined) return;
  const proofValue = JsonValueSchema.parse(proof);
  if (!isFreshOccurrenceProof(intent, run.envelope, { schemaHash: deriveSchemaHash(completion.proofSchema, "output"), value: proofValue })) return;
  const outputValue = JsonValueSchema.parse(commitContract.output.parse(Reflect.apply(completion.outputFromProof, undefined, [proof])));
  const proofSource = exact || attributed ? "recovery-probe" : "operator-attestation";
  const { commit, checkpoint } = cancelledSaveProof.build(input.database.authority, { descriptor: input.descriptor, nodeId: node.id, run, intent, commitContract,
    operator: LOCAL_OPERATOR_ACTOR_ID, implFingerprint: taskImplFingerprint(commitContract), proofSource, proofValue, outputValue, confirmedAt, ids: input.ids });
  return { decision: "present", commit, checkpoint };
}

function settle(input: Read, bound: Bound, activity: RecoveryActivity, verdict: RuntimeProbeVerdict) {
  return input.database.withAuthorityTransaction(() => {
    input.signal.throwIfAborted();
    input.assertCurrent();
    const { intent, absent } = bound;
    const now = input.probe.clock.now().toISOString();
    const current = bindAnswer(input, bound);
    if (saveDigest([bound.commitInput, bound.prepareInput ?? null]) !== saveDigest([current.commitInput, current.prepareInput ?? null])) {
      throw new Error("cancelled-save-input-changed");
    }
    const proof = verdict.state === "present" ? presentProof(input, bound, verdict, now)
      : verdict.state === "absent" && absent && isFreshParkedWriteAbsence(intent, verdict.evidence, now)
        ? { decision: "absent", settlement: { state: "operator-confirmed-absent", writeIntentId: intent.writeIntentId, generation: intent.generation,
          operator: LOCAL_OPERATOR_ACTOR_ID, confirmedAt: now, evidence: verdict.evidence } } : undefined;
    if (proof === undefined) return false;
    input.database.writes.settleCancelledSave({ activity, proof });
    return true;
  });
}

function anotherWorkerOpened(error: unknown) {
  if (!(error instanceof RecoveryActivityError) || !(error.cause instanceof Error)) return false;
  return error.cause.message === "recovery-activity-already-opened" || error.cause.message === "timeline-event-identity-conflict";
}

function answerCannotBeRebuilt(error: unknown) {
  if (error instanceof WriteCommitInputRebuildError) return true;
  if (!(error instanceof Error)) return false;
  return error.message === "cancelled-save-proof-unavailable" || error.message === "cancelled-save-sample"
    || error.message.startsWith("refusing ")
    || error.message.startsWith("cancelled-save-") && error.message !== "cancelled-save-duplicate-claim";
}

function answerArm(command: Pending["command"]) {
  if (confirmsSavedWrite(command)) return "operator-confirmed-saved" as const;
  if (command.type === "resolve-write-absent") return "operator-confirmed-absent" as const;
  return "recheck" as const;
}

function answerNode(input: Read, answer: Pending) {
  try {
    return requireWriteResolutionBinding({ repositories: input.database.authority, descriptor: input.descriptor,
      intent: answer.intent, run: answer.run, arm: answerArm(answer.command) }).node;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const node = descriptorRuntimeNodes(input.descriptor).find(candidate => candidate.kind === "transaction" && candidate.id === answer.recheck.nodeId);
    if (node === undefined || node.kind !== "transaction") throw error;
    return node;
  }
}

function endUnusableAnswer(input: Read, answer: Pending) {
  const { database, descriptor, workerId, signal, probe, sessions, configureRun } = input;
  const { run, intent, command, audit, recheck } = answer;
  const claim = { commandId: command.commandId, auditId: audit.auditId, runVersion: recheck.expectedRunVersion,
    workerId, nonce: input.ids.uuid(), auditDigest: saveDigest(audit) };
  endCancelledSaveRead({ operation: "parked-write-check", answer: claim, repositories: database.authority, run, intent,
    descriptor, node: answerNode(input, answer), commitInput: undefined, signal, probe, sessions, configureRun });
}

function finishUnusableAnswer(input: Read, answer: Pending, error: unknown) {
  const started = input.database.authority.timelineEvents.get(answerActivityId(answer.command.commandId)) !== undefined;
  if (started || !answerCannotBeRebuilt(error)) return false;
  let ended = false;
  try {
    endUnusableAnswer(input, answer);
    ended = true;
  } catch (endError) {
    if (!anotherWorkerOpened(endError)) throw endError;
  }
  if (ended) input.probe.log.warn("The stored answer cannot be rebuilt. The cancelled run’s save remains unclear.");
  return true;
}

export async function readCancelledAnswer(input: Read, answer: Pending) {
  try {
    await checkAnswer(input, answer);
  } catch (error) {
    if (anotherWorkerOpened(error)) return;
    if (finishUnusableAnswer(input, answer, error)) return;
    if (error instanceof BrowserSessionClosureUnprovedError || error instanceof RecoveryActivityError
      || input.database.authority.timelineEvents.get(answerEndId(answer.command.commandId)) === undefined) throw error;
    input.signal.throwIfAborted();
    input.probe.log.warn("The check failed. The cancelled run’s save remains unclear.");
  }
}

async function checkAnswer(input: Read, answer: Pending) {
  const { database, descriptor, workerId, signal, probe, sessions, configureRun } = input;
  const { run, intent, command, audit, recheck } = answer;
  const repositories = database.authority;
  const claim = { commandId: command.commandId, auditId: audit.auditId, runVersion: recheck.expectedRunVersion, workerId, nonce: input.ids.uuid(), auditDigest: saveDigest(audit) };
  const current = liveAnswer(repositories, run, answer.before, probe.clock.now().toISOString());
  if (current?.command.commandId !== command.commandId) return;
  const bound = bindAnswer(input, current);
  const { node, commitInput } = bound;
  input.assertCurrent();
  if (repositories.timelineEvents.get(answerActivityId(command.commandId)) !== undefined) return;
  await readRecoveryProbe({ operation: "parked-write-check", answer: claim, repositories, run: current.run, intent, descriptor, node, commitInput,
    signal, probe, sessions, configureRun }, { parkedRecheck: command.type === "recheck-write",
    ...(recheck.transactionId === undefined ? {} : { transactionId: recheck.transactionId }) }, async deps => {
    if (bound.absent) await verifyCancelledInputs({ database, descriptor, run, intent, node, signal, ...input.gateSources === undefined ? {} : { gateSources: input.gateSources } }, deps);
  }, (activity, verdict) => settle(input, bound, activity, verdict));
}
