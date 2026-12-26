import { isStoredRecordIntegrityFailure } from "./authority-errors.js";
import { UnreadableWrite } from "./subject-writes.js";
import { waitingSave } from "./cancelled-save.js";
import type { CommandAuditRecord, CommandRequest } from "../../../rules/commands/commands.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck, isCurrentWriteAttempt, isRunningParkedCheck, ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
type Answered = Parked & { recheck: NonNullable<Parked["recheck"]> };

function answerTransitionVersion(repositories: AuthorityRepositories, run: RunRecord, intent: Answered): number | undefined {
  const { runId, startAt } = run.envelope;
  const { commandId: answerId, expectedRunVersion } = intent.recheck;
  const commandId = lifecycleCommandId("write-recheck", answerId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.request.operation !== "transition"
    || audit.result.kind !== "run" || audit.result.runId !== runId || audit.result.appliedVersion !== expectedRunVersion + 1
    || audit.result.appliedVersion > run.version || audit.request.commandId !== commandId
    || !repositories.lifecycleJournal.matchesOutcome(audit)) return;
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
  for (const intent of repositories.writeIntents.listUnresolved()) {
    const keys = [`run:${intent.runId}`, `attempt:${intent.currentAttemptId}`];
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

type Check = Extract<CommandRequest, { type: "check-parked-write" }>;

function checkMatches(run: RunRecord, intent: Answered, command: Check, audit: CommandAuditRecord | undefined): boolean {
  const { target, requestedBy, source } = command;
  const { runId, workflowId, itemId, runAttempt, writeIntentId, generation, currentAttemptId, bindingProofDigest } = intent;
  const expected = { ...target, runId, workflowId, itemId, runAttempt, traceId: run.envelope.traceId, nodeId: intent.recheck.nodeId,
    writeIntentId, intentGeneration: generation, writeAttemptId: currentAttemptId, bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest };
  const affected = [{ family: "worker-browser", workerId: target.workerId }, { family: "run", runId }];
  if (requestedBy !== "local-operator" || source !== "run-detail" || canonicalJsonStringify(target) !== canonicalJsonStringify(expected)
    || target.runVersion > intent.recheck.expectedRunVersion || target.intentVersion >= intent.version) return false;
  if (audit === undefined) return !isRunningParkedCheck(command, currentAttemptId, intent.recheck.requestedAt);
  return audit.parkedWriteCheck !== undefined && audit.versionChanges.length === 0
    && audit.result.state === "applied" && audit.result.commandId === command.commandId
    && canonicalJsonStringify(audit.result.affectedTargets) === canonicalJsonStringify(affected);
}

function checkOrder(run: RunRecord, intent: Answered, command: Check, audit: CommandAuditRecord | undefined) {
  const { writeAttemptId, writeIntentId, intentGeneration, occurrenceKeyDigest, intentVersion } = command.target;
  if (writeAttemptId !== intent.currentAttemptId && writeIntentId !== intent.writeIntentId) return "other";
  if (intentGeneration < intent.generation && writeAttemptId !== intent.currentAttemptId
    && occurrenceKeyDigest === intent.idempotencyKeyDigest && intentVersion < intent.version) return command;
  return checkMatches(run, intent, command, audit) ? "check" : "invalid";
}

function answerOrder(run: RunRecord, intent: Answered, command: CommandRequest, audit: CommandAuditRecord | undefined) {
  if (command.type === "check-parked-write") return checkOrder(run, intent, command, audit);
  if (command.family !== "run" || (command.type !== "recheck-write" && command.type !== "resolve-write-absent" && command.type !== "fail-read-back")) return "invalid";
  if (command.target.runId !== intent.runId) return "invalid";
  if (command.commandId === intent.recheck.commandId) return "current";
  if (command.target.expectedVersion >= intent.recheck.expectedRunVersion) return "invalid";
  return command.target.writeAttemptId === intent.currentAttemptId ? "earlier" : "other";
}

type PriorChecks = Map<string, { command: Check; audit: CommandAuditRecord | undefined }[]>;

function closePriorChecks(repositories: AuthorityRepositories, run: RunRecord, prior: PriorChecks, command: CommandRequest) {
  if (command.type !== "resolve-write-absent") return true;
  const checks = prior.get(command.target.writeAttemptId);
  if (checks === undefined) return true;
  const proof = writeAnswerVersion(repositories, run, command.commandId);
  if (proof === false || !checks.every(check => checkMatches(run, proof.intent, check.command, check.audit))) return false;
  prior.delete(command.target.writeAttemptId);
  return true;
}

function latestAnswer(repositories: AuthorityRepositories, run: RunRecord, intent: Answered) {
  const prior: PriorChecks = new Map();
  let found = false;
  for (const { command, audit } of repositories.commands.listSaveDecisions(intent.runId, intent.currentAttemptId)) {
    if (audit === undefined) {
      if (found || command.type !== "check-parked-write") return false;
    } else {
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return false;
      if (audit.result.state !== "applied") continue;
    }
    const order = answerOrder(run, intent, command, audit);
    if (order === "other") {
      if (!closePriorChecks(repositories, run, prior, command)) return false;
      continue;
    }
    if (found || order === "invalid") return false;
    if (typeof order === "object") {
      const checks = prior.get(order.target.writeAttemptId) ?? [];
      checks.push({ command: order, audit });
      prior.set(order.target.writeAttemptId, checks);
    }
    found = order === "current";
    if (found && prior.size !== 0) return false;
  }
  return found;
}

function provedAnswer(repositories: AuthorityRepositories, run: RunRecord, intent: Parked) {
  if (intent.recheck === undefined || run.claimGeneration === 0) return false;
  const answer = writeAnswerVersion(repositories, run, intent.recheck.commandId);
  return answer !== false && canonicalJsonStringify(answer.intent) === canonicalJsonStringify(intent)
    && !repositories.lifecycleJournal.hasCompetingWriteTransition(intent.runId, lifecycleCommandId("write-recheck", intent.recheck.commandId), answer.version)
    && soleOwner(repositories, answer.intent) && latestAnswer(repositories, run, answer.intent);
}

export function holdsWriteAnswer(repositories: AuthorityRepositories, run: RunRecord, replay?: "claim-replay"): boolean {
  if (run.lifecycle.state !== "queued" && run.lifecycle.state !== "claimed" && (replay === undefined || runClaim(run) === undefined)) return false;
  const { holds } = saveReads(repositories);
  const { runId, workflow, itemId, attempt, traceId, startAt, dryRun } = run.envelope;
  const key = canonicalJsonStringify([runId, workflow, itemId, attempt, traceId, startAt ?? null, dryRun, run.version, run.claimGeneration]);
  const cached = holds.get(key);
  if (cached !== undefined) return cached;
  const held = checkWriteAnswer(repositories, run) !== false;
  holds.set(key, held);
  return held;
}

function checkWriteAnswer(repositories: AuthorityRepositories, run: RunRecord): boolean | { state: "damaged"; error: Error } {
  try {
    const saves = ownedSaves(repositories, run.envelope.runId);
    const parked = saves.find(intent => intent.status === "parked");
    if (parked !== undefined) return !provedAnswer(repositories, run, parked);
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

function assertNoUnlinkedFailure(repositories: AuthorityRepositories, run: RunRecord, intent: Parked): void {
  for (const command of repositories.commands.listRunWriteAnswers(intent.runId)) {
    if (command.family === "run" && command.type === "fail-read-back" && command.target.writeIntentId === intent.writeIntentId
      && command.target.intentGeneration === intent.generation && command.target.writeAttemptId === intent.currentAttemptId) {
      writeAnswerVersion(repositories, run, command.commandId, "missing");
    }
  }
}

export function recordedFailure(repositories: AuthorityRepositories, run: RunRecord) {
  const { state } = run.lifecycle;
  if ((state !== "queued" && state !== "claimed") || run.claimGeneration === 0 || run.cancelRequested === true) return undefined;
  const parked = ownedSaves(repositories, run.envelope.runId).filter(intent => intent.status === "parked");
  const [intent] = parked;
  const command = intent === undefined ? undefined : linkedFailure(repositories, intent);
  if (parked.length !== 1 || command === undefined) {
    for (const save of parked) assertNoUnlinkedFailure(repositories, run, save);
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

export function recordedEndingWriteAttempts(repositories: AuthorityRepositories, writeIntents: readonly WriteIntentRecord[], unreadable: Set<string>): string[] {
  return writeIntents.flatMap(intent => {
    if (intent.status !== "parked") return [];
    const run = repositories.runs.get(intent.runId);
    if (run === undefined) return [];
    const proof = readWriteAudit(() => recordedFailure(repositories, run));
    if (proof.state === "audit-mismatch") {
      unreadable.add(intent.runId);
      return [];
    }
    return proof.value?.intent.currentAttemptId === intent.currentAttemptId ? [intent.currentAttemptId] : [];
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
