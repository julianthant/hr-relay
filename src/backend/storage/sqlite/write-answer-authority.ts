import { waitingSave } from "./cancelled-save.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck, confirmsSavedWrite, ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Answers = ReturnType<AuthorityRepositories["commands"]["listRunWriteAnswers"]>;
type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
type Answered = Parked & { recheck: NonNullable<Parked["recheck"]> };

function answerTransitionVersion(repositories: AuthorityRepositories, run: RunRecord, intent: Answered): number | undefined {
  const { runId, startAt } = run.envelope;
  const { commandId: answerId, expectedRunVersion } = intent.recheck;
  const commandId = lifecycleCommandId("write-recheck", answerId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.request.operation !== "transition"
    || audit.result.kind !== "run" || audit.result.runId !== runId || audit.result.appliedVersion !== expectedRunVersion + 1
    || audit.result.appliedVersion > run.version) return;
  const request = { commandId, runId, startAt, expectedVersion: expectedRunVersion, lifecycle: { state: "queued" },
    writeResolution: { kind: "recheck", commandId: answerId, writeIntentId: intent.writeIntentId, generation: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest } };
  return canonicalJsonStringify(audit.request.request) === canonicalJsonStringify(request) ? audit.result.appliedVersion : undefined;
}

function matchesRun(run: RunRecord, intent: Answered): boolean {
  const { runId, workflow, itemId, attempt, startAt, traceId } = run.envelope;
  return !run.envelope.dryRun && intent.runId === runId && intent.workflowId === workflow && intent.itemId === itemId
    && intent.runAttempt === attempt && startAt === intent.recheck.nodeId && intent.bindingProof.afterPrepareSpanPath === `${traceId}/${startAt}/prepare`;
}

function writeAnswerVersion(repositories: AuthorityRepositories, run: RunRecord, answerId: string, link?: "missing"): Readonly<{ intent: Answered; version: number }> | false {
  const audit = repositories.commandAudits.findByCommand(answerId);
  const parked = audit?.writeResolution;
  if (audit?.result.state !== "applied") return false;
  if (link === "missing") throw new ParkedWriteAuditMismatchError("recorded-failure-link-mismatch");
  if (parked?.status !== "parked" || parked.recheck === undefined) return false;
  const intent = { ...parked, recheck: parked.recheck };
  const version = answerTransitionVersion(repositories, run, intent);
  if (!matchesRun(run, intent) || version === undefined) return false;
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  const command = repositories.commands.get(answerId);
  if (attempt === undefined || command === undefined) return false;
  authenticateParkedWriteRecheck(intent, attempt, command, audit);
  return { intent, version };
}

export function provesWriteAnswer(repositories: AuthorityRepositories, run: RunRecord): boolean {
  return run.envelope.startAt !== undefined && repositories.commands.listRunWriteAnswers(run.envelope.runId)
    .some(({ commandId }) => writeAnswerVersion(repositories, run, commandId) !== false);
}

export function hasWriteAnswerAfterStop(repositories: AuthorityRepositories, run: RunRecord): boolean {
  return run.cancelRequested !== true && provesWriteAnswer(repositories, run);
}

export function linkedFailure(repositories: AuthorityRepositories, intent: WriteIntentRecord) {
  if (intent.status !== "parked" || intent.recheck === undefined) return undefined;
  const command = repositories.commands.get(intent.recheck.commandId);
  return command?.family === "run" && command.type === "fail-read-back" ? command : undefined;
}

function assertNoUnlinkedFailure(repositories: AuthorityRepositories, run: RunRecord, intent: Parked, answers: Answers): void {
  for (const command of answers) {
    if (command.family === "run" && command.type === "fail-read-back" && command.target.writeIntentId === intent.writeIntentId
      && command.target.intentGeneration === intent.generation && command.target.writeAttemptId === intent.currentAttemptId) {
      writeAnswerVersion(repositories, run, command.commandId, "missing");
    }
  }
}

export function recordedFailure(repositories: AuthorityRepositories, run: RunRecord, answers?: Answers) {
  const { state } = run.lifecycle;
  if ((state !== "queued" && state !== "claimed") || run.claimGeneration === 0 || run.cancelRequested === true) return undefined;
  const parked = repositories.writeIntents.listByRun(run.envelope.runId).filter(intent => intent.status === "parked");
  const [intent] = parked;
  const command = intent === undefined ? undefined : linkedFailure(repositories, intent);
  if (parked.length !== 1 || command === undefined) {
    if (parked.length === 0) return undefined;
    const commands = answers ?? repositories.commands.listRunWriteAnswers(run.envelope.runId);
    for (const save of parked) assertNoUnlinkedFailure(repositories, run, save, commands);
    return undefined;
  }
  const answer = writeAnswerVersion(repositories, run, command.commandId);
  if (answer === false || canonicalJsonStringify(answer.intent) !== canonicalJsonStringify(intent)) {
    throw new ParkedWriteAuditMismatchError("recorded-failure-proof-mismatch");
  }
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  if (attempt?.outcome.state !== "parked") throw new ParkedWriteAuditMismatchError("recorded-failure-attempt-mismatch");
  return { intent: answer.intent, commandId: command.commandId, reason: attempt.outcome.authorityReason };
}

export function readWriteAudit<T>(read: () => T) {
  try {
    return { state: "read" as const, value: read() };
  } catch (error) {
    if (error instanceof ParkedWriteAuditMismatchError) return { state: "audit-mismatch" as const };
    throw error;
  }
}

export function hasUnreadableEnding(repositories: AuthorityRepositories, run: RunRecord): boolean {
  return readWriteAudit(() => recordedFailure(repositories, run)).state === "audit-mismatch";
}

function linkedShutdownAnswer(repositories: AuthorityRepositories, run: RunRecord, answers: Answers) {
  const failure = recordedFailure(repositories, run, answers);
  if (failure !== undefined) return failure.intent;
  if (run.lifecycle.state !== "queued" || run.claimGeneration === 0 || run.cancelRequested === true) return undefined;
  const unresolved = repositories.writeIntents.listByRun(run.envelope.runId)
    .filter(intent => intent.status !== "committed" && intent.status !== "observed-present");
  const [intent] = unresolved;
  if (unresolved.length !== 1 || intent?.status !== "parked" || intent.recheck === undefined) return undefined;
  const command = repositories.commands.get(intent.recheck.commandId);
  if (command?.family !== "run" || !(command.type === "resolve-write-absent" || confirmsSavedWrite(command))) return undefined;
  const answer = writeAnswerVersion(repositories, run, command.commandId);
  return answer !== false && canonicalJsonStringify(answer.intent) === canonicalJsonStringify(intent) ? answer.intent : undefined;
}

function latestAnswer(repositories: AuthorityRepositories, intent: Answered, answers: Answers): boolean {
  const { commandId, expectedRunVersion } = intent.recheck;
  for (const command of answers) {
    if (command.family !== "run" || !("writeAttemptId" in command.target) || command.target.writeAttemptId !== intent.currentAttemptId
      || command.commandId === commandId || command.target.expectedVersion < expectedRunVersion) continue;
    const audit = repositories.commandAudits.findByCommand(command.commandId);
    if (audit === undefined || (audit.result.state !== "rejected" && audit.result.state !== "conflict")
      || audit.result.commandId !== command.commandId || audit.versionChanges.length !== 0 || audit.affectedDependencyIds.length !== 0
      || !repositories.commands.matchesOutcome(command.commandId, audit, "refused")) return false;
  }
  return true;
}

export function unresolvedAttemptCounts(writes: readonly WriteIntentRecord[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const intent of writes) {
    if (intent.status === "committed" || intent.status === "observed-present") continue;
    const id = intent.currentAttemptId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function hasSettledShutdownAnswer(repositories: AuthorityRepositories, commandId: string): boolean {
  const selectedAudit = repositories.commandAudits.findByCommand(commandId);
  if (selectedAudit?.result.state !== "applied" || !repositories.commands.matchesOutcome(commandId, selectedAudit, "succeeded")) return false;
  return true;
}

export function shutdownAnswer(repositories: AuthorityRepositories, run: RunRecord, counts: ReadonlyMap<string, number>) {
  if (run.lifecycle.state !== "queued" && run.lifecycle.state !== "claimed") return undefined;
  const answers = repositories.commands.listRunWriteAnswers(run.envelope.runId);
  const answer = linkedShutdownAnswer(repositories, run, answers);
  if (answer === undefined || counts.get(answer.currentAttemptId) !== 1 || !latestAnswer(repositories, answer, answers)) return undefined;
  return hasShutdownTransition(repositories, answer) ? answer : undefined;
}

function hasShutdownTransition(repositories: AuthorityRepositories, answer: Answered): boolean {
  const { commandId, expectedRunVersion } = answer.recheck;
  if (!hasSettledShutdownAnswer(repositories, commandId)) return false;
  const transition = { commandId: lifecycleCommandId("write-recheck", commandId), version: expectedRunVersion + 1 };
  const { lifecycleJournal } = repositories;
  const owner = lifecycleJournal.findRunRevision(answer.runId, transition.version);
  const audit = lifecycleJournal.findAuditByCommand(transition.commandId);
  if (owner?.commandId !== transition.commandId || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
    || String(audit.auditId) !== transition.commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(owner)
    || !lifecycleJournal.matchesOutcome(audit)
    || lifecycleJournal.hasCompetingWriteTransition(answer.runId, transition)) return false;
  return true;
}

export function recordedEndingWriteAttempts(repositories: AuthorityRepositories, writeIntents: readonly WriteIntentRecord[], unreadable: Set<string>) {
  const counts = unresolvedAttemptCounts(writeIntents);
  return writeIntents.flatMap(intent => {
    if (intent.status !== "parked") return [];
    const run = repositories.runs.get(intent.runId);
    if (run === undefined) return [];
    const proof = readWriteAudit(() => shutdownAnswer(repositories, run, counts));
    if (proof.state === "audit-mismatch") {
      unreadable.add(intent.runId);
      return [];
    }
    if (proof.value?.currentAttemptId !== intent.currentAttemptId || proof.value.writeIntentId !== intent.writeIntentId) return [];
    const { runId, writeIntentId, currentAttemptId } = proof.value;
    return [{ runId, writeIntentId, currentAttemptId }];
  });
}

export function actsOnNotSaved(repositories: AuthorityRepositories, run: RunRecord, intent: WriteIntentRecord): boolean {
  if (intent.status !== "parked" || intent.recheck === undefined || runClaim(run) === undefined) return false;
  const { commandId } = intent.recheck;
  const answer = writeAnswerVersion(repositories, run, commandId);
  return answer !== false && canonicalJsonStringify(answer.intent) === canonicalJsonStringify(intent)
    && repositories.commands.get(commandId)?.type === "resolve-write-absent";
}

export function canRestoreQueuedWrite(repositories: AuthorityRepositories, run: RunRecord, intent: Parked): boolean {
  if (run.lifecycle.state !== "queued" || run.cancelRequested !== true || run.claimGeneration === 0 || run.pause !== undefined
    || run.delegationRefresh?.phase === "waiting" || intent.recheck === undefined || run.version !== intent.recheck.expectedRunVersion + 1) return false;
  const answer = writeAnswerVersion(repositories, run, intent.recheck.commandId);
  return answer !== false && canonicalJsonStringify(answer.intent) === canonicalJsonStringify(intent) && answer.version === run.version;
}

export function canCancelWaitingSave(repositories: Pick<AuthorityRepositories, "writeIntents" | "writeAttempts">, run: RunRecord) {
  if (run.lifecycle.state !== "parked-write" || run.envelope.dryRun) return false;
  const saved = waitingSave(repositories, run);
  return saved?.intent.writeIntentId === run.lifecycle.writeIntentId && saved.intent.generation === run.lifecycle.intentGeneration;
}
