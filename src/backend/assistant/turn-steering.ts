import {
  ASSISTANT_INPUT_ITEMS_MAX, type AssistantFailureCode, type AssistantInferenceResult, type AssistantInputItem,
  type AssistantM1ConversationView, type AssistantM1Request,
} from "../../models/dashboard/assistant.js";
import type { AssistantAccount } from "../accounts/assistant-access-router.js";
import { AssistantHistoryRefusal } from "../storage/sqlite/assistant-history.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../rules/validation/canonical-json.js";
import type { ServerReplyBinding } from "./replies.js";
import { separationsCrossCheckIntent } from "./separations-cross-check.js";
import {
  acceptTurn, activeTurn, beginTurn, closure, MAX_MODEL_CALLS, MAX_TOOL_OUTPUT_BYTES, toolRefusalCode, type ActiveTurn,
} from "./turn-state.js";
import { settleJoined, type SettledTurn } from "./turn-settlement.js";
import { asksForCheck } from "./worksheet-check-plan.js";
import { asksToWatch } from "./plugins/watcher/index.js";
import { joinedWorkflowRequest, type WorkflowRequest } from "./workflow-selection.js";
import type { Assemble, HistoryFull, ToolOutcome, Tools } from "./model-turn.js";

type CarriedTurn = Readonly<{
  messageId: string;
  text: string;
  steps: readonly AssistantInputItem[];
  model: string;
  authority: Parameters<AssistantAccount["revalidateAuthority"]>[0];
}>;
export type SelectedRun = Readonly<{ runId: string; revision: number }>;
export type Carry = Readonly<{
  closedProposal: boolean;
  pdfChoiceSource: string | undefined;
  ordinal: number;
  approvalMode: NonNullable<AssistantM1Request["approvalMode"]>;
  turns: readonly CarriedTurn[];
  outcomes: ReadonlyMap<string, ToolOutcome>;
  unrecovered: ReadonlyMap<string, AssistantFailureCode>;
  startedLinks: ReadonlyMap<string, ServerReplyBinding>;
  workflows: WorkflowRequest;
  selectedRun: SelectedRun | undefined;
}>;
export type Handover = Readonly<{ settled: SettledTurn; next: ActiveTurn }>;

const WITHDRAWN = canonicalJsonStringify({ status: "withdrawn", text: "A new message arrived before the operator saw this. Do it again only if it is still wanted." });
const LOCAL_CHANGE = /^(?:please\s+)?(?:set|reset|turn|enable|disable|clear|remove|unset|mark|rename|replace|link|unlink|undo|revert)\b/iu;
const STARTED_ONLY = /^Started \d+ read-only session\(s\)\.$/u;
const ITEMS_PER_CALL = 3;

export function carriedSteps({ options, selected }: ActiveTurn, { steps, model, authority }: CarriedTurn): readonly AssistantInputItem[] {
  if (model === selected.preference.slug && options.account.revalidateAuthority(authority)) return steps;
  return steps.filter(item => !("type" in item) || item.type !== "reasoning");
}

export const carriedCallIds = (carry: Carry | undefined): readonly string[] => (carry?.turns ?? []).flatMap(turn => turn.steps)
  .flatMap(item => "type" in item && item.type === "function_call" ? [item.call_id] : []);

type StoredMessage = AssistantM1ConversationView["messages"][number];
const instructs = ({ payload: { recording } }: StoredMessage): boolean => recording.kind === "accepted-turn" && recording.acceptedTurn.proposalAnswer === null;
function joinedNext(row: StoredMessage, reply: StoredMessage | undefined): boolean {
  return row.delivery === "answered" && instructs(row)
    && (reply === undefined || reply.payload.parts.length > 0 && reply.payload.parts.every(part => part.kind === "session"));
}

function failedAfterStart({ payload: { parts } }: StoredMessage): boolean {
  return parts.some(part => part.kind === "session") && parts.some(part => part.kind === "text" && part.runs[0]?.kind === "failure");
}

function endedEarly(messages: readonly StoredMessage[]): ReadonlySet<string> {
  const replies = new Map<string, StoredMessage>(), ended = new Set<string>();
  let finished = true;
  for (const row of messages.toReversed()) {
    if (row.payload.recording.kind === "reply") replies.set(row.payload.recording.acceptedMessageId, row);
    if (row.role !== "operator") continue;
    const reply = replies.get(row.id);
    if (!joinedNext(row, reply)) {
      const failed = reply !== undefined && failedAfterStart(reply);
      finished = row.delivery === "answered" && !failed;
      if (failed && instructs(row)) ended.add(row.id);
    } else if (!finished) ended.add(row.id);
  }
  return ended;
}

export function replayedRows({ history, conversationId, now }: ActiveTurn, beforeOrdinal: number) {
  const ended = endedEarly(history.conversation(conversationId, now())?.messages ?? []);
  let cut = false;
  return history.replay(conversationId, beforeOrdinal, now()).flatMap(row => {
    if (row.role === "operator") {
      cut = row.messageId !== undefined && ended.has(row.messageId);
      return cut ? [] : [row];
    }
    return [cut && STARTED_ONLY.test(row.modelText) ? { ...row, modelText: `${row.modelText} That answer then ended early.` } : row];
  });
}

const changesLocally = (message: string): boolean => LOCAL_CHANGE.test(message.trim()) || asksToWatch(message);

function needsOwnAnswer({ options, checks, conversationId, owner, answerCommand }: ActiveTurn, message: string): boolean {
  return answerCommand(message) || changesLocally(message) || options.crossCheck !== undefined
    && (separationsCrossCheckIntent(message) !== undefined || asksForCheck(message, checks.read(conversationId, owner)));
}

type Waiting = Readonly<{ state: "none" | "file-unavailable" }> | Readonly<{ state: "message"; message: string }>;
function firstWaiting({ history, conversationId, now }: ActiveTurn): Waiting {
  try {
    const head = history.queueView(conversationId, now())?.items[0];
    return head === undefined ? { state: "none" } : { state: "message", message: head.message };
  } catch (error) {
    if (error instanceof AssistantHistoryRefusal && error.code === "ASSISTANT_ATTACHMENT_UNAVAILABLE") return { state: "file-unavailable" };
    throw error;
  }
}

function repeatedStart({ output, code }: ToolOutcome): ToolOutcome {
  return { starts: true, output: canonicalJsonStringify({ status: "already-started", text: "This was started earlier in this answer. Nothing new was started.",
    ...(code === undefined ? { result: JsonValueSchema.parse(JSON.parse(output)) } : {}) }) };
}

function carriedOutcomes({ ctx: { carry }, outcomes, startedCalls }: Tools): ReadonlyMap<string, ToolOutcome> {
  return new Map([...outcomes].flatMap(([key, outcome]): [string, ToolOutcome][] => {
    if (startedCalls.has(key)) return [[key, repeatedStart(outcome)]];
    return carry?.outcomes.get(key) === outcome || outcome.starts === true && outcome.code === "ASSISTANT_UNKNOWN_NOT_REPLAYABLE" ? [[key, outcome]] : [];
  }));
}

function carryOf(tools: Tools, workflows: WorkflowRequest): Carry {
  const { ctx, reads, selectedRun, input, firstStep, unshown, authority, unrecovered, startedLinks } = tools;
  const steps = input.slice(firstStep)
    .map(item => "type" in item && item.type === "function_call_output" && unshown.has(item.call_id) ? { ...item, output: WITHDRAWN } : item);
  return {
    pdfChoiceSource: ctx.pdfChoiceSource,
    closedProposal: ctx.yesWithFiles || ctx.carry?.closedProposal === true,
    ordinal: ctx.carry?.ordinal ?? ctx.acceptance.ordinal, unrecovered, startedLinks, workflows, selectedRun,
    approvalMode: reads.sessions?.fullAccessHeld() === true ? ctx.approvalMode : "ask",
    turns: [...ctx.carry?.turns ?? [], { messageId: ctx.messageId, text: ctx.masked, steps, model: ctx.selected.preference.slug, authority }],
    outcomes: carriedOutcomes(tools),
  };
}

export type InputRules = Readonly<{ assemble: Assemble; historyFull: HistoryFull }>;
class SeparateAnswerError extends Error {}
function assertJoins(next: ActiveTurn, { facts, selectedRun }: Tools, { assemble, historyFull }: InputRules): void {
  const assembled = assemble(next, facts, undefined, undefined);
  if ("code" in assembled) throw new AssistantHistoryRefusal(assembled.code);
  if (assembled.selectedRun?.runId !== selectedRun?.runId) throw new SeparateAnswerError();
  if (historyFull(assembled.input, MAX_TOOL_OUTPUT_BYTES) || assembled.input.length + MAX_MODEL_CALLS * ITEMS_PER_CALL > ASSISTANT_INPUT_ITEMS_MAX) {
    throw new AssistantHistoryRefusal("ASSISTANT_CHAT_FULL");
  }
}

type TakenIn = Readonly<{ state: "stays-waiting" | "separate" }> | Readonly<{ state: "taken"; handover: Handover }>;
function takeIn(tools: Tools, rules: InputRules): TakenIn {
  const { ctx, sessionParts, assertAuthority, facts } = tools;
  const { state, table, atomic, history, conversationId, now } = ctx, controller = new AbortController();
  assertAuthority();
  let handover: Handover;
  try {
    handover = table.assemble(() => atomic(() => {
      const settled = settleJoined(ctx, sessionParts, assertAuthority), head = history.queueHead(conversationId, now());
      if (head === undefined) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
      const { stored } = acceptTurn(state, { request: head.request, controller, signal: controller.signal, queued: head });
      if (stored === undefined || stored.check !== undefined) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
      const workflows = joinedWorkflowRequest(tools, stored.masked, facts.facts);
      if (workflows === undefined) throw new SeparateAnswerError();
      const next = activeTurn(stored, carryOf(tools, workflows));
      assertJoins(next, tools, rules);
      return { settled, next };
    }));
  } catch (error) {
    if (error instanceof SeparateAnswerError) return { state: "separate" };
    if (error instanceof AssistantHistoryRefusal || toolRefusalCode(error) !== undefined) return { state: "stays-waiting" };
    throw error;
  }
  beginTurn(handover.next);
  return { state: "taken", handover };
}

export function nextMessage(tools: Tools, step: number, rules: InputRules): Handover | Readonly<{ reason: AssistantFailureCode }> | undefined {
  const { ctx, crossCheck } = tools;
  if (crossCheck !== undefined) return undefined;
  const waiting = firstWaiting(ctx), steered = ctx.steered.has(ctx.conversationId);
  if (waiting.state !== "message" || !steered && step === 0 && ctx.carry === undefined) return undefined;
  const result = changesLocally(ctx.request.message) || needsOwnAnswer(ctx, waiting.message) ? { state: "separate" as const } : takeIn(tools, rules);
  if (result.state === "taken") return result.handover;
  return result.state === "separate" && steered ? { reason: "ASSISTANT_CANCELLED" } : undefined;
}

type StepResult = Readonly<{ state: "interrupted" }> | Readonly<{ state: "completed"; response: AssistantInferenceResult }>;
type ModelRequest = Readonly<{ takesMessages: boolean; infer: (signal: AbortSignal) => Promise<AssistantInferenceResult> }>;
export async function interruptible(ctx: ActiveTurn, { infer, takesMessages }: ModelRequest): Promise<StepResult> {
  if (!takesMessages) return { state: "completed", response: await infer(ctx.signal) };
  const active = ctx.live.get(ctx.conversationId), step = new AbortController();
  if (active === undefined) throw new Error("assistant-active-turn-missing");
  active.step = step;
  try {
    const response = await infer(AbortSignal.any([ctx.signal, step.signal]));
    return step.signal.aborted ? { state: "interrupted" } : { state: "completed", response };
  } catch (error) {
    if (!step.signal.aborted || ctx.signal.aborted || closure(error)) throw error;
    return { state: "interrupted" };
  } finally { active.step = undefined; }
}
