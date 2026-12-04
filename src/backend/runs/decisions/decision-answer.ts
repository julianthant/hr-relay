import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { DecisionAnswerWireSchema, type DecisionAnswerWire, type RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import type { RunRecord } from "../../../models/run/record.js";
import { authenticateParkedWriteResolution } from "../../../rules/write-safety/parked-resolution.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunDetailQueryDeps } from "../queries/run-detail-types.js";

export type DecisionAnswerer = (commandId: string, option: Readonly<{ id: string; label: string }>, at: string) => DecisionAnswerWire;

/** Who answered: the stored command's actor, named by the one local profile; an assistant source answers on that person's behalf. */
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

export function runDetailDecisions({ canonical, operatorName }: Pick<RunDetailQueryDeps, "canonical" | "operatorName">,
  run: RunRecord, workflowAvailable: boolean, decision: RunDecisionWire | undefined) {
  const database = canonical?.database;
  const settledSaveDecision = workflowAvailable && database !== undefined && operatorName !== undefined && run.envelope.workflow === "separations"
    ? database.withAuthorityReadSnapshot(() => settledAssistantSaveDecision(database.authority, run, operatorName)) : undefined;
  return { ...(decision === undefined ? {} : { decision }), ...(settledSaveDecision === undefined ? {} : { settledSaveDecision }) };
}
