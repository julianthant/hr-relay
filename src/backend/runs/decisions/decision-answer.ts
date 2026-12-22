import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { DecisionAnswerWireSchema, type DecisionAnswerWire, type RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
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

type SavedDecisionReads = Readonly<{
  commands: Pick<AuthorityRepositories["commands"], "get">;
  commandAudits: Pick<AuthorityRepositories["commandAudits"], "get">;
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listByRun"> & {
    getPublication(intentId: string): { timeline: { eventId: string } } | undefined;
  };
  writeAttempts: Pick<AuthorityRepositories["writeAttempts"], "get">;
  timelineEvents: { get(eventId: string, runId: string): { cursor: number } | undefined };
}>;

function savedDecisionText(taskId: string, exact: boolean) {
  const record = PARKED_WRITE_RECORDS[taskId];
  return {
    title: record === undefined ? "Did the write save?" : `Did the ${record.record} save in ${record.system}?`,
    option: { id: "saved", label: record === undefined ? "Saved" : `Saved in ${record.system}`,
      hint: exact ? "The operator answered Saved. Relay verified the selected transaction number."
        : "Confirmed by the operator. Relay found one matching record but did not prove that this run made it.",
      send: { via: "command", family: "run", type: "recheck-write" } } as const,
  };
}

function answeredWrite(repositories: SavedDecisionReads, intent: Extract<WriteIntentRecord, { status: "committed" }>,
  operatorName: () => string) {
  const { resolution, writeIntentId, taskId } = intent;
  if (resolution?.decision !== "present") return [];
  const { writeIntents, writeAttempts, commands, commandAudits, timelineEvents } = repositories;
  const command = commands.get(resolution.commandId);
  if (command?.type !== "recheck-write") return [];
  const exact = command.payload.transactionId !== undefined && taskId === "ucpath/create-termination";
  if (!confirmsSavedWrite(command) && !exact) return [];
  const { audit } = authenticateParkedWriteResolution(intent, writeAttempts.get(intent.currentAttemptId), command, commandAudits.get(resolution.auditId));
  if (audit.writeResolution?.status !== "parked") throw new Error("SAVE_DECISION_PARK_MISSING");
  const publication = writeIntents.getPublication(writeIntentId);
  if (publication === undefined) throw new Error("SAVE_DECISION_PUBLICATION_MISSING");
  const event = timelineEvents.get(publication.timeline.eventId, intent.runId);
  if (event === undefined) throw new Error("SAVE_DECISION_ORDER_MISSING");
  const { title, option } = savedDecisionText(taskId, exact);
  const decision: RunDecisionWire = {
    type: audit.writeResolution.parkedCode === "unknown" ? "write-unknown" : "write-parked",
    title,
    options: [option],
    answer: decisionAnswerer(commands, operatorName)(command.commandId, option, resolution.resolvedAt),
  };
  return [{ id: publication.timeline.eventId, order: event.cursor, decision }];
}

export function settledSaveDecisions(repositories: SavedDecisionReads, run: RunRecord, operatorName: () => string) {
  return repositories.writeIntents.listByRun(run.envelope.runId)
    .flatMap(intent => intent.status === "committed" ? answeredWrite(repositories, intent, operatorName) : [])
    .sort((left, right) => left.order - right.order);
}

export function runDetailDecisions({ canonical, operatorName }: Pick<RunDetailQueryDeps, "canonical" | "operatorName">,
  run: RunRecord, workflowAvailable: boolean, decision: RunDecisionWire | undefined) {
  const database = canonical?.database;
  const settled = workflowAvailable && database !== undefined && operatorName !== undefined
    ? database.withAuthorityReadSnapshot(() => settledSaveDecisions(database.authority, run, operatorName)) : [];
  return { ...(decision === undefined ? {} : { decision }), ...(settled.length === 0 ? {} : { settledSaveDecisions: settled }) };
}
