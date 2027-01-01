import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../models/run/record.js";
import { UcpathExactTransactionInput } from "../../models/systems/ucpath/read-exact-transaction.js";
import { UcpathTerminationTargetSchema } from "../../models/ui/ucpath-smart-hr-termination.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { UcpathCheckInput } from "../../models/workflows/ucpath-check/input.js";
import { FingerprintSchema, LocalDateSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { authenticateParkedWriteRecheck } from "../../rules/write-safety/parked-resolution.js";
import { isFailedReadBack } from "../../rules/write-safety/write-authority-reason.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { rebuildCommitInput, requireWriteResolutionBinding } from "../runtime/writes/write-resolution-binding.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import type { SaveDecisionReview } from "./run-action-proposals.js";
import { readUcpathCheckResult } from "./ucpath-check-evidence.js";

type Saved = Extract<SaveDecisionReview, { state: "saved" }>;
export type BoundSaveDecision = Readonly<{ target: Saved["target"]; occurrenceKeyDigest: Saved["occurrenceKeyDigest"];
  input: UcpathExactTransactionInput; retainedBinding: string; parkedAt: string }>;
const checkInputHash = deriveSchemaHash(UcpathCheckInput, "output");

type SaveRepositories = Pick<AuthorityRepositories,
  "writeIntents" | "writeAttempts" | "commands" | "commandAudits" | "runCheckpoints" | "gateResults" | "runs" | "timelineEvents" | "runStateFacts">;

function eligibleRun(run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined) {
  const { envelope, lifecycle } = run;
  if (lifecycle.state !== "parked-write" || envelope.dryRun || descriptor === undefined || descriptor.id !== envelope.workflow
    || hasProtectedSubject(run.input.parsed.protectedBindings)) return undefined;
  return { descriptor, envelope, lifecycle };
}

function parkedWrite(repositories: SaveRepositories,
  run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined) {
  const eligible = eligibleRun(run, descriptor);
  if (eligible === undefined) return undefined;
  const { envelope, lifecycle } = eligible;
  const intent = repositories.writeIntents.get(lifecycle.writeIntentId);
  if (intent?.status !== "parked" || intent.recheck !== undefined || intent.taskId !== "ucpath/create-termination" || intent.system !== "ucpath"
    || intent.runId !== envelope.runId || intent.generation !== lifecycle.intentGeneration || intent.workflowId !== envelope.workflow
    || intent.itemId !== envelope.itemId || intent.runAttempt !== envelope.attempt) return undefined;
  return { intent, ...eligible };
}

function priorSelections(repositories: SaveRepositories, run: RunRecord, parked: NonNullable<ReturnType<typeof parkedWrite>>,
  attempt: NonNullable<ReturnType<SaveRepositories["writeAttempts"]["get"]>>) {
  const { intent, lifecycle } = parked;
  const retained = repositories.commandAudits.parkedWriteSelections(intent.runId, intent.currentAttemptId);
  const selections = new Set<string>();
  for (const audit of retained) {
    const command = repositories.commands.get(audit.request.commandId);
    if (command?.type !== "recheck-write" || command.source !== "run-detail" || command.payload.transactionId === undefined)
      throw new Error("ASSISTANT_SAVE_SELECTION_COMMAND_MISMATCH");
    const historic = authenticateParkedWriteRecheck(audit.writeResolution, attempt, command, audit).intent;
    if (historic.version >= intent.version || command.target.expectedVersion >= run.version
      || historic.system !== intent.system || historic.taskId !== intent.taskId || historic.idempotencyKeyDigest !== intent.idempotencyKeyDigest
      || Date.parse(audit.completedAt) > Date.parse(lifecycle.parkedAt)) throw new Error("ASSISTANT_SAVE_SELECTION_PARK_MISMATCH");
    selections.add(command.payload.transactionId);
  }
  return { retained, selections };
}

export function readSaveDecisionBinding(repositories: SaveRepositories,
  run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined): BoundSaveDecision | "ineligible" | "unbound" | "conflict" {
  const parked = parkedWrite(repositories, run, descriptor);
  if (parked === undefined) return "ineligible";
  const { intent, lifecycle, envelope } = parked;
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  if (attempt?.outcome.state !== "parked" || isFailedReadBack(attempt.outcome.authorityReason.code)) return "ineligible";
  const { retained, selections } = priorSelections(repositories, run, parked, attempt);
  const [transactionNumber] = selections;
  if (transactionNumber === undefined) return "unbound";
  if (selections.size !== 1) return "conflict";
  const { node } = requireWriteResolutionBinding({ arm: "recheck", descriptor: parked.descriptor, run, intent, repositories });
  const input = UcpathTerminationTargetSchema.parse(rebuildCommitInput(repositories, parked.descriptor, node, { run, intent, arm: "recheck" }));
  return { target: { runId: envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
    writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest }, occurrenceKeyDigest: intent.idempotencyKeyDigest,
    input: UcpathExactTransactionInput.parse({ emplId: input.emplId, transactionNumber }), parkedAt: lifecycle.parkedAt,
    retainedBinding: sha256Hex(canonicalJsonStringify({ intent, audits: retained.map(audit => audit.auditId) })) };
}

function saveState(state: Exclude<NonNullable<ReturnType<typeof readUcpathCheckResult>>["state"], "saved">): SaveDecisionReview {
  switch (state) {
    case "denied":
    case "withdrawn":
    case "not-saved":
      return { state: "conflict" };
    case "transaction-not-found":
    case "found":
    case "not-found":
    case "multiple-matches":
    case "contacts-on-file":
    case "no-contacts":
      return { state: "no-proof" };
    default:
      throw new Error(`UCPath save decision received an unhandled check state: ${String(state satisfies never)}`);
  }
}

export function compareSaveDecision(binding: BoundSaveDecision, check: RunRecord,
  repositories: Pick<AuthorityRepositories, "runResults">, workflow: Parameters<typeof readUcpathCheckResult>[2]): SaveDecisionReview {
  const { envelope, input, completion } = check;
  if (envelope.runId === binding.target.runId || envelope.shape !== "single"
    || Date.parse(envelope.enqueuedAt) < Date.parse(binding.parkedAt) || input.parsed.schemaHash !== checkInputHash) return { state: "no-proof" };
  const checkInput = UcpathCheckInput.safeParse(input.parsed.value);
  if (!checkInput.success || checkInput.data.checkKind !== "transaction") return { state: "no-proof" };
  let result;
  try { result = readUcpathCheckResult(repositories, check, workflow); }
  catch (error) { if (error instanceof AssistantToolRefusal) return { state: "no-proof" }; throw error; }
  if (result === null || completion?.kind !== "done") return { state: "no-proof" };
  if (checkInput.data.emplId !== binding.input.emplId || checkInput.data.transactionNumber !== binding.input.transactionNumber)
    return { state: "conflict" };
  if (result.state !== "saved") return saveState(result.state);
  const evidence: Saved["evidence"] = { runId: envelope.runId, version: check.version,
    day: LocalDateSchema.parse(searchPartitionDay(new Date(envelope.enqueuedAt))), resultDigest: completion.resultDigest };
  return { state: "saved", reviewed: FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ binding, evidence }))),
    checkRun: check, date: result.savedDate.slice(0, 5), target: binding.target, occurrenceKeyDigest: binding.occurrenceKeyDigest,
    transactionId: binding.input.transactionNumber, evidence };
}
