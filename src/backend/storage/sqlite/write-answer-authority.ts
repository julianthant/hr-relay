import { isStoredRecordIntegrityFailure } from "./authority-errors.js";
import { UnreadableWrite } from "./subject-writes.js";
import { waitingSave } from "./cancelled-save.js";
import { latestSaveDecision } from "./save-decision-order.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck, confirmsSavedWrite, isCurrentWriteAttempt, ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Answers = ReturnType<AuthorityRepositories["commands"]["listRunWriteAnswers"]>;
type Decisions = ReturnType<AuthorityRepositories["commands"]["listSaveDecisions"]>;
type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
type Answered = Parked & { recheck: NonNullable<Parked["recheck"]> };
type Shutdown = Readonly<{ answer: Answered; answers: Answers }>;

function answerTransitionVersion(repositories: AuthorityRepositories, run: RunRecord, intent: Answered): number | undefined {
  const { runId, startAt } = run.envelope;
  const { commandId: answerId, expectedRunVersion } = intent.recheck;
  const commandId = lifecycleCommandId("write-recheck", answerId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.request.operation !== "transition"
    || audit.result.kind !== "run" || audit.result.runId !== runId || audit.result.appliedVersion !== expectedRunVersion + 1
    || audit.result.appliedVersion > run.version || audit.request.commandId !== commandId
    || String(audit.auditId) !== commandId || !repositories.lifecycleJournal.matchesOutcome(audit)) return;
  const transition = repositories.lifecycleJournal.getCommand(commandId);
  if (transition === undefined || canonicalJsonStringify(transition) !== canonicalJsonStringify(audit.request)) return;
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

export const SAVE_ANSWER_HOLD = "Relay cannot verify the latest save answer. Ask support to check the record. Do not save again.";

type SaveReads = { owners?: Map<string, string | null>; holds: Map<string, boolean>; saves: Map<string, readonly WriteIntentRecord[]> };
const readsByScope = new WeakMap<object, SaveReads>();

function saveReads(repositories: AuthorityRepositories): SaveReads {
  const scope = repositories.commands.saveDecisionScope(repositories);
  if (scope === undefined) return { holds: new Map(), saves: new Map() };
  const reads = readsByScope.get(scope) ?? { holds: new Map<string, boolean>(), saves: new Map<string, readonly WriteIntentRecord[]>() };
  readsByScope.set(scope, reads);
  return reads;
}

function ownedSaves(repositories: AuthorityRepositories, runId: string) {
  const { saves } = saveReads(repositories);
  const prior = saves.get(runId);
  if (prior !== undefined) return prior;
  const current = repositories.writeIntents.listOwned(runId);
  saves.set(runId, current);
  return current;
}

function unresolvedOwners(repositories: AuthorityRepositories) {
  const owners = new Map<string, string | null>();
  for (const intent of repositories.writeIntents.listForShutdown()) {
    if (intent.status === "committed" || intent.status === "observed-present") continue;
    const keys = [`run:${intent.runId}`, `attempt:${intent.currentAttemptId}`];
    if (intent.status === "retryable" && intent.resolution !== undefined) {
      keys.push(`command:${intent.resolution.commandId}`, `audit:${intent.resolution.auditId}`);
    }
    if (intent.status === "parked" && intent.recheck !== undefined) {
      keys.push(`command:${intent.recheck.commandId}`, `audit:${intent.recheck.auditId}`);
    }
    for (const key of keys) owners.set(key, owners.has(key) ? null : intent.writeIntentId);
  }
  return owners;
}

function soleOwner(repositories: AuthorityRepositories, intent: Answered): boolean {
  const { bindingProof, runId, runAttempt, taskId, currentAttemptId, recheck } = intent;
  const attempt = repositories.writeAttempts.latestForIntent(intent.writeIntentId);
  if (bindingProof.runId !== runId || bindingProof.attempt !== runAttempt || bindingProof.taskId !== taskId
    || attempt === undefined || !isCurrentWriteAttempt(intent, attempt) || bindingProof.leaseId !== attempt.leaseId) return false;
  const reads = saveReads(repositories);
  reads.owners ??= unresolvedOwners(repositories);
  const { owners } = reads;
  return [`run:${runId}`, `attempt:${currentAttemptId}`, `command:${recheck.commandId}`, `audit:${recheck.auditId}`]
    .every(key => owners.get(key) === intent.writeIntentId);
}

function provedAnswer(repositories: AuthorityRepositories, run: RunRecord, intent: Parked, shutdown?: Shutdown) {
  if (intent.recheck === undefined || run.claimGeneration === 0) return false;
  const answer = writeAnswerVersion(repositories, run, intent.recheck.commandId);
  if (answer === false || canonicalJsonStringify(answer.intent) !== canonicalJsonStringify(intent)
    || repositories.lifecycleJournal.hasCompetingWriteTransition(intent.runId, { commandId: lifecycleCommandId("write-recheck", intent.recheck.commandId), version: answer.version })
    || !soleOwner(repositories, answer.intent)) return false;
  const decisions = repositories.commands.listSaveDecisions(intent.runId, intent.currentAttemptId);
  return latestSaveDecision(decisions, run, answer.intent, id => writeAnswerVersion(repositories, run, id))
    && (shutdown === undefined || settledShutdownAnswer(repositories, shutdown, decisions));
}

export function holdsWriteAnswer(repositories: AuthorityRepositories, run: RunRecord, scope?: "active-claim"): boolean {
  if (run.lifecycle.state !== "queued" && run.lifecycle.state !== "claimed" && (scope === undefined || runClaim(run) === undefined)) return false;
  const { holds } = saveReads(repositories);
  const { runId, workflow, itemId, attempt, traceId, startAt, dryRun } = run.envelope;
  const key = canonicalJsonStringify([runId, workflow, itemId, attempt, traceId, startAt ?? null, dryRun, run.version, run.claimGeneration]);
  const cached = holds.get(key);
  if (cached !== undefined) return cached;
  const held = checkWriteAnswer(repositories, run) !== false;
  holds.set(key, held);
  return held;
}

function checkWriteAnswer(repositories: AuthorityRepositories, run: RunRecord, shutdown?: Shutdown): boolean | { state: "damaged"; error: Error } {
  try {
    const saves = ownedSaves(repositories, run.envelope.runId);
    const parked = saves.find(intent => intent.status === "parked");
    if (shutdown !== undefined && parked?.writeIntentId !== shutdown.answer.writeIntentId) return true;
    if (parked !== undefined) return !provedAnswer(repositories, run, parked, shutdown);
    if (run.envelope.startAt === undefined) return false;
    return repositories.commands.listSaveDecisions(run.envelope.runId).some(({ command, audit }) =>
      command.family === "run" && (command.type === "recheck-write" || command.type === "resolve-write-absent" || command.type === "fail-read-back")
      && !saves.some(save => save.writeIntentId === command.target.writeIntentId)
      && (audit === undefined || audit.result.state === "applied"));
  } catch (error) {
    if (error instanceof ParkedWriteAuditMismatchError || error instanceof UnreadableWrite || isStoredRecordIntegrityFailure(error)) return { state: "damaged", error };
    throw error;
  }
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
  const parked = ownedSaves(repositories, run.envelope.runId).filter(intent => intent.status === "parked");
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

function settledShutdownAnswer(repositories: AuthorityRepositories, { answer: intent, answers }: Shutdown, decisions: Decisions): boolean {
  const audits = new Map(decisions.map(({ command, audit }) => [command.commandId, audit] as const));
  const { commandId, expectedRunVersion } = intent.recheck;
  const selected = audits.get(commandId);
  if (selected?.result.state !== "applied" || !repositories.commands.matchesOutcome(commandId, selected, "succeeded")) return false;
  return answers.every(command => {
    if (command.family !== "run" || !("writeAttemptId" in command.target) || command.target.writeAttemptId !== intent.currentAttemptId
      || command.commandId === commandId || command.target.expectedVersion < expectedRunVersion) return true;
    const audit = audits.get(command.commandId);
    return audit !== undefined && (audit.result.state === "rejected" || audit.result.state === "conflict")
      && audit.result.commandId === command.commandId && audit.versionChanges.length === 0 && audit.affectedDependencyIds.length === 0
      && repositories.commands.matchesOutcome(command.commandId, audit, "refused");
  });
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

export function shutdownAnswer(repositories: AuthorityRepositories, run: RunRecord, counts: ReadonlyMap<string, number>) {
  if (run.lifecycle.state !== "queued" && run.lifecycle.state !== "claimed") return undefined;
  const answers = repositories.commands.listRunWriteAnswers(run.envelope.runId);
  const answer = linkedShutdownAnswer(repositories, run, answers);
  if (answer === undefined) return undefined;
  const held = checkWriteAnswer(repositories, run, { answer, answers });
  if (typeof held === "object") throw new ParkedWriteAuditMismatchError("shutdown-answer-damaged", { cause: held.error });
  if (held || counts.get(answer.currentAttemptId) !== 1) return undefined;
  return hasShutdownTransition(repositories, answer) ? answer : undefined;
}

function hasShutdownTransition(repositories: AuthorityRepositories, answer: Answered): boolean {
  const { commandId, expectedRunVersion } = answer.recheck;
  const transition = { commandId: lifecycleCommandId("write-recheck", commandId), version: expectedRunVersion + 1 };
  const { lifecycleJournal } = repositories;
  const owner = lifecycleJournal.findRunRevision(answer.runId, transition.version);
  return owner?.commandId === transition.commandId;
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
  return !holdsWriteAnswer(repositories, run) && ownedSaves(repositories, run.envelope.runId)
    .some(save => save.writeIntentId === intent.writeIntentId && canonicalJsonStringify(save) === canonicalJsonStringify(intent));
}

export function canCancelWaitingSave(repositories: Pick<AuthorityRepositories, "writeIntents" | "writeAttempts">, run: RunRecord) {
  if (run.lifecycle.state !== "parked-write" || run.envelope.dryRun) return false;
  const saved = waitingSave(repositories, run);
  return saved?.intent.writeIntentId === run.lifecycle.writeIntentId && saved.intent.generation === run.lifecycle.intentGeneration;
}
