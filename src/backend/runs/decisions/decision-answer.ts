import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { DecisionAnswerWireSchema, type DecisionAnswerWire, type RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import type { RunRecord } from "../../../models/run/record.js";
import { authenticateParkedWriteResolution, confirmsSavedWrite } from "../../../rules/write-safety/parked-resolution.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { PARKED_WRITE_RECORDS } from "./decision-catalog.js";
import type { RunDetailQueryDeps } from "../queries/run-detail-types.js";

export type DecisionAnswerer = (commandId: string, option: Readonly<{ id: string; label: string }>, at: string) => DecisionAnswerWire;

export function decisionAnswerer(commands: Pick<AuthorityRepositories["commands"], "get">, operatorName: () => string): DecisionAnswerer {
  return (commandId, option, at) => {
    const command = commands.get(commandId);
    if (command === undefined) throw new Error(`DECISION_ANSWER_COMMAND_MISSING: ${commandId}`);
    if (command.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) throw new Error(`DECISION_ANSWER_ACTOR_UNKNOWN: ${command.requestedBy}`);
    const name = operatorName();
    const evidence = command.type === "recheck-write" ? command.payload.assistantEvidence : undefined;
    return DecisionAnswerWireSchema.parse({ optionId: option.id, label: option.label, at,
      actor: command.source.startsWith("assistant") ? { kind: "assistant", onBehalfOf: { name } } : { kind: "person", name },
      ...(evidence === undefined ? {} : { evidence: { runId: evidence.runId, day: evidence.day } }) });
  };
}

export function settledAssistantSaveDecision({ writeIntents, writeAttempts, commands, commandAudits }: Readonly<{
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listByRun">;
  writeAttempts: Pick<AuthorityRepositories["writeAttempts"], "get">;
  commands: Pick<AuthorityRepositories["commands"], "get">;
  commandAudits: Pick<AuthorityRepositories["commandAudits"], "get">;
}>, run: RunRecord, operatorName: () => string): RunDecisionWire | undefined {
  const intent = writeIntents.listByRun(run.envelope.runId).find(candidate => candidate.status === "committed"
    && candidate.taskId === "ucpath/create-termination" && candidate.runAttempt === run.envelope.attempt
    && candidate.resolution?.decision === "present");
  if (intent?.status !== "committed" || intent.resolution === undefined) return undefined;
  const resolution = intent.resolution;
  const command = commands.get(resolution.commandId);
  if (command?.type !== "recheck-write" || command.source !== "assistant" || command.payload.assistantEvidence === undefined) return undefined;
  const { audit } = authenticateParkedWriteResolution(intent, writeAttempts.get(intent.currentAttemptId), command, commandAudits.get(resolution.auditId));
  const requested = audit.writeResolution;
  if (requested?.status !== "parked") throw new Error("ASSISTANT_SAVE_DECISION_PARK_MISSING");
  const option = { id: "saved", label: "Saved in UCPath", send: { via: "command", family: "run", type: "recheck-write" } } as const;
  return { type: requested.parkedCode === "unknown" ? "write-unknown" : "write-parked", title: "Did the termination save in UCPath?",
    options: [option], answer: decisionAnswerer(commands, operatorName)(command.commandId, option, resolution.resolvedAt) };
}

type SavedDecisionReads = Parameters<typeof settledAssistantSaveDecision>[0] & Readonly<{
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "getPublication">;
}>;

export function settledOperatorSaveDecision(repositories: SavedDecisionReads, run: RunRecord, operatorName: () => string): RunDecisionWire | undefined {
  const { writeIntents, writeAttempts, commands, commandAudits } = repositories;
  const intent = writeIntents.listByRun(run.envelope.runId).findLast(candidate => candidate.status === "committed"
    && candidate.runAttempt === run.envelope.attempt && candidate.resolution?.decision === "present"
    && writeIntents.getPublication(candidate.writeIntentId)?.ledger.proofSource === "operator-attestation");
  if (intent?.status !== "committed" || intent.resolution === undefined) return undefined;
  const { commandId, auditId, resolvedAt } = intent.resolution;
  const { audit, command } = authenticateParkedWriteResolution(intent, writeAttempts.get(intent.currentAttemptId),
    commands.get(commandId), commandAudits.get(auditId));
  const record = PARKED_WRITE_RECORDS[intent.taskId];
  if (audit.writeResolution?.status !== "parked" || !confirmsSavedWrite(command)) throw new Error("OPERATOR_SAVE_DECISION_UNPROVED");
  const option = { id: "saved", label: record === undefined ? "Saved" : `Saved in ${record.system}`, hint: "Confirmed by the operator. Relay found one matching record but did not prove that this run made it.",
    send: { via: "command", family: "run", type: "recheck-write" } } as const;
  return { type: audit.writeResolution.parkedCode === "unknown" ? "write-unknown" : "write-parked",
    title: record === undefined ? "Did the write save?" : `Did the ${record.record} save in ${record.system}?`, options: [option],
    answer: decisionAnswerer(commands, operatorName)(commandId, option, resolvedAt) };
}

export function runDetailDecisions({ canonical, operatorName }: Pick<RunDetailQueryDeps, "canonical" | "operatorName">,
  run: RunRecord, workflowAvailable: boolean, decision: RunDecisionWire | undefined) {
  const database = canonical?.database;
  const settledSaveDecision = workflowAvailable && database !== undefined && operatorName !== undefined
    ? database.withAuthorityReadSnapshot(() => settledOperatorSaveDecision(database.authority, run, operatorName)
      ?? (run.envelope.workflow === "separations" ? settledAssistantSaveDecision(database.authority, run, operatorName) : undefined)) : undefined;
  return { ...(decision === undefined ? {} : { decision }), ...(settledSaveDecision === undefined ? {} : { settledSaveDecision }) };
}
