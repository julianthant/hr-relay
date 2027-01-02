import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { DecisionAnswerWireSchema, type DecisionAnswerWire, type RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../models/run/record.js";
import { confirmsSavedWrite } from "../../../rules/write-safety/parked-resolution.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { cancelledSaveHistory } from "../trust/cancelled-save-receipt.js";
import { PARKED_WRITE_RECORDS } from "./decision-catalog.js";
import type { RunDetailQueryDeps } from "../queries/run-detail-types.js";

export type DecisionAnswerer = (commandId: string, option: Readonly<{ id: string; label: string }>, at: string) => DecisionAnswerWire;

export function decisionAnswerer(commands: Pick<AuthorityRepositories["commands"], "get">, operatorName: () => string | undefined): DecisionAnswerer {
  return (commandId, option, at) => {
    const command = commands.get(commandId);
    if (command === undefined) throw new Error(`DECISION_ANSWER_COMMAND_MISSING: ${commandId}`);
    if (command.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) throw new Error(`DECISION_ANSWER_ACTOR_UNKNOWN: ${command.requestedBy}`);
    const name = operatorName(), person = name === undefined ? {} : { name };
    const evidence = command.type === "recheck-write" ? command.payload.assistantEvidence : undefined;
    const number = command.type === "recheck-write" && option.id === "saved" ? command.payload.transactionId : undefined;
    return DecisionAnswerWireSchema.parse({ optionId: option.id, label: number === undefined ? option.label : `${option.label} · ${number}`, at,
      actor: command.source.startsWith("assistant") ? { kind: "assistant", onBehalfOf: person } : { kind: "person", ...person },
      ...(evidence === undefined ? {} : { evidence: { runId: evidence.runId, day: evidence.day } }) });
  };
}

type SavedDecisionReads = Parameters<typeof authenticateStoredParkedWriteRecheck>[0] & Readonly<{
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listByRun"> & {
    getPublication(intentId: string): { timeline: { eventId: string } } | undefined;
  };
  timelineEvents: { get(eventId: string, runId: string): { cursor: number } | undefined };
}>;

function savedDecisionText(taskId: string, exact: boolean) {
  const record = PARKED_WRITE_RECORDS[taskId];
  return {
    title: record === undefined ? "Did the write save?" : `Did the ${record.record} save in ${record.system}?`,
    option: { id: "saved", label: record === undefined ? "Saved" : `Saved in ${record.system}`,
      hint: exact ? "Relay verified the selected transaction number"
        : "Confirmed by the operator. Relay found one matching record but did not prove that this run made it.",
      send: { via: "command", family: "run", type: "recheck-write" } } as const,
  };
}

function staffCheckText(taskId: string, reason: string | undefined, completedAt: string) {
  if (taskId !== "servicenow/submit-inquiry" || !reason?.startsWith("Checked by staff · ")) return undefined;
  return {
    title: "ServiceNow ticket and PDF", option: { id: "saved", label: reason, hint: completedAt,
      send: { via: "command", family: "run", type: "recheck-write" } } as const,
  };
}

function answeredWrite(repositories: SavedDecisionReads, intent: Extract<WriteIntentRecord, { status: "committed" }>,
  operatorName: () => string | undefined) {
  const { resolution, writeIntentId, taskId } = intent;
  if (resolution?.decision !== "present") return [];
  const { writeIntents, commands, timelineEvents } = repositories;
  const command = commands.get(resolution.commandId);
  if (command?.type !== "recheck-write") return [];
  const exact = command.payload.transactionId !== undefined && taskId === "ucpath/create-termination";
  if (!confirmsSavedWrite(command) && !exact) return [];
  const { audit } = authenticateStoredParkedWriteRecheck(repositories, intent, resolution);
  if (audit.writeResolution?.status !== "parked") throw new Error("SAVE_DECISION_PARK_MISSING");
  const publication = writeIntents.getPublication(writeIntentId);
  if (publication === undefined) throw new Error("SAVE_DECISION_PUBLICATION_MISSING");
  const event = timelineEvents.get(publication.timeline.eventId, intent.runId);
  if (event === undefined) throw new Error("SAVE_DECISION_ORDER_MISSING");
  const staff = staffCheckText(taskId, command.reason, audit.completedAt);
  const { title, option } = staff ?? savedDecisionText(taskId, exact);
  const decision: RunDecisionWire = {
    type: audit.writeResolution.parkedCode === "unknown" ? "write-unknown" : "write-parked",
    title,
    options: [option],
    answer: decisionAnswerer(commands, operatorName)(command.commandId, option, staff === undefined ? resolution.resolvedAt : audit.completedAt),
  };
  return [{ id: publication.timeline.eventId, order: event.cursor, decision }];
}

export function settledSaveDecisions(repositories: SavedDecisionReads, run: RunRecord, operatorName: () => string | undefined) {
  return repositories.writeIntents.listByRun(run.envelope.runId)
    .flatMap(intent => intent.status === "committed" ? answeredWrite(repositories, intent, operatorName) : [])
    .sort((left, right) => left.order - right.order);
}

function answeredSaves(repositories: AuthorityRepositories, run: RunRecord, operatorName: () => string | undefined,
  auditFor: RunDetailQueryDeps["cancelledAnswerAudit"]) {
  const decisions = settledSaveDecisions(repositories, run, operatorName);
  const history = cancelledSaveHistory(repositories, run, auditFor);
  if (history === undefined) return { decisions, cancelledSaveSettlement: undefined };
  const { eventId, after, answer } = history;
  const { commandId, requestedBy, target } = answer.command;
  const cancelledSaveSettlement = {
    runId: target.runId, commandId, requestedBy, writeAttemptId: answer.attempt.writeAttemptId,
    optionId: answer.command.type === "resolve-write-absent" ? "not-saved" : "saved",
  } as const;
  if (after.status === "committed") return { decisions, cancelledSaveSettlement };
  const event = repositories.timelineEvents.get(eventId);
  if (event === undefined) throw new Error("SAVE_DECISION_ORDER_MISSING");
  const option = { id: "not-saved", label: "Not saved", send: { via: "command", family: "run", type: "resolve-write-absent" } } as const;
  const decision: RunDecisionWire = {
    type: answer.before.parkedCode === "unknown" ? "write-unknown" : "write-parked",
    title: savedDecisionText(after.taskId, false).title,
    options: [option],
    answer: decisionAnswerer(repositories.commands, operatorName)(answer.command.commandId, option, after.resolvedAt),
  };
  return { decisions: [...decisions, { id: eventId, order: event.cursor, decision }], cancelledSaveSettlement };
}

export function runDetailDecisions({ canonical, operatorName, cancelledAnswerAudit }: Pick<RunDetailQueryDeps, "canonical" | "operatorName" | "cancelledAnswerAudit">,
  run: RunRecord, workflowAvailable: boolean, decision: RunDecisionWire | undefined) {
  const database = canonical?.database;
  const { decisions, cancelledSaveSettlement } = workflowAvailable && database !== undefined && operatorName !== undefined
    ? database.withAuthorityReadSnapshot(() => answeredSaves(database.authority, run, operatorName, cancelledAnswerAudit))
    : { decisions: [], cancelledSaveSettlement: undefined };
  return {
    ...(decision === undefined ? {} : { decision }),
    ...(cancelledSaveSettlement === undefined ? {} : { cancelledSaveSettlement }),
    ...(decisions.length === 0 ? {} : { settledSaveDecisions: decisions }),
  };
}
