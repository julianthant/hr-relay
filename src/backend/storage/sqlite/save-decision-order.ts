import type { RunRecord } from "../../../models/run/record.js";
import { isRunningParkedCheck } from "../../../rules/write-safety/parked-resolution.js";
import type { CommandAuditRecord, CommandRequest } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
type Answered = Parked & { recheck: NonNullable<Parked["recheck"]> };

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

type ReadAnswer = (commandId: string) => false | { intent: Answered };

function closePriorChecks(readAnswer: ReadAnswer, run: RunRecord, prior: PriorChecks, command: CommandRequest) {
  if (command.type !== "resolve-write-absent") return true;
  const checks = prior.get(command.target.writeAttemptId);
  if (checks === undefined) return true;
  const proof = readAnswer(command.commandId);
  if (proof === false || !checks.every(check => checkMatches(run, proof.intent, check.command, check.audit))) return false;
  prior.delete(command.target.writeAttemptId);
  return true;
}

type Decisions = ReturnType<AuthorityRepositories["commands"]["listSaveDecisions"]>;

export function latestSaveDecision(decisions: Decisions, run: RunRecord, intent: Answered, readAnswer: ReadAnswer) {
  const prior: PriorChecks = new Map();
  let found = false;
  for (const { command, audit } of decisions) {
    if (audit === undefined) {
      if (found || command.type !== "check-parked-write") return false;
    } else {
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return false;
      if (audit.result.state !== "applied") continue;
    }
    const order = answerOrder(run, intent, command, audit);
    if (order === "other") {
      if (!closePriorChecks(readAnswer, run, prior, command)) return false;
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
