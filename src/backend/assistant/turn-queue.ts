import type { z } from "zod";
import {
  AssistantTurnOperationSchema, type AssistantM1RespondEnvelope, type AssistantTurnOperationResult, type AssistantTurnQueue,
} from "../../models/dashboard/assistant.js";
import { emitFaultWithCauses } from "../logs/debug-events.js";
import { AssistantHistoryRefusal, type AssistantM1HistoryRepository, type AssistantQueuedTurn } from "../storage/sqlite/assistant-history.js";
import type { ServiceState } from "./turn-state.js";
import { captureNamedCheck } from "./worksheet-check-scope.js";

type Operation = z.output<typeof AssistantTurnOperationSchema>;
type Respond = (state: ServiceState, input: unknown, signal: AbortSignal, queued?: AssistantQueuedTurn) => Promise<AssistantM1RespondEnvelope>;

export function kickQueue(state: ServiceState, conversationId: string, respond: Respond): void {
  const { live, options, now, draining } = state;
  const recordQueueFailure = (error: unknown) => queueFailure(state, error);
  queueMicrotask(() => {
    if (state.queueClosed || live.has(conversationId)) return;
    try {
      const head = options.history().queueHead(conversationId, now());
      if (head === undefined) return;
      const task = respond(state, head.request, new AbortController().signal, head).then(envelope => {
        if (envelope.kind === "result" && envelope.result.state === "no-reply" && envelope.receipt === undefined) {
          recordQueueFailure(new AssistantHistoryRefusal(envelope.result.reason));
        }
      }, recordQueueFailure);
      draining.add(task);
      void task.finally(() => { draining.delete(task); });
    } catch (error) { recordQueueFailure(error); }
  });
}

function queueFailure(state: ServiceState, error: unknown): void {
  if (error instanceof AssistantHistoryRefusal && error.code === "ASSISTANT_CONVERSATION_STALE") return;
  emitFaultWithCauses(state.options.debugEvents, undefined, error, { category: "http", area: "assistant-turn", reason: "queue-drain-failed", code: "ASSISTANT_UNAVAILABLE" });
}

function changeQueue(state: ServiceState, history: AssistantM1HistoryRepository, operation: Exclude<Operation, { operation: "stop" | "send-now" }>, id: string) {
  const { options, answerCommand, now, liveAnswers } = state;
  const text = operation.operation === "enqueue" ? operation.request.message : operation.operation === "edit" ? operation.message : undefined;
  const approval = text !== undefined && answerCommand(text);
  const selection = operation.operation === "enqueue" ? options.selectedModel() : undefined;
  selection?.assertCurrent();
  const captured = operation.operation === "enqueue" ? { ...operation, request: captureNamedCheck(options.crossCheck?.workbooks, operation.request) } : operation;
  if (!history.changeQueue(captured, now(), selection?.preference, approval)) return;
  if (operation.operation !== "enqueue") forgetIntent(state, id, operation);
  else if (approval) liveAnswers.set(id, operation.request.messageId);
}

function forgetIntent({ liveAnswers, sendNow }: ServiceState, id: string, { operation, messageId }: Extract<Operation, { operation: "edit" | "remove" }>): void {
  if (liveAnswers.get(id) === messageId) liveAnswers.delete(id);
  if (operation === "remove" && sendNow.get(id) === messageId) sendNow.delete(id);
}

type Target = Pick<Extract<Operation, { operation: "stop" }>, "conversationId" | "messageId">;

function stopAnswer(state: ServiceState, history: AssistantM1HistoryRepository, { conversationId, messageId }: Target): void {
  const { live, now, operatorStop, carries, options } = state;
  const active = live.get(conversationId), activeId = history.queueView(conversationId, now())?.activeId;
  if (activeId === null && carries.get(conversationId)?.from.includes(messageId) === true) {
    carries.delete(conversationId);
    return;
  }
  if (active === undefined || activeId !== active.messageId || active.messageId !== messageId && !active.continues.includes(messageId)) {
    throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
  }
  active.controller.abort(operatorStop);
  options.changed?.(conversationId);
}

function sendWaitingNow(state: ServiceState, history: AssistantM1HistoryRepository, { conversationId, messageId }: Target): void {
  const { live, now, sendNow, options } = state;
  if (history.queueView(conversationId, now())?.items.some(item => item.messageId === messageId) !== true) {
    const accepted = history.conversation(conversationId, now())?.messages.some(row => row.id === messageId && row.role === "operator");
    if (accepted !== true) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
    return;
  }
  sendNow.set(conversationId, messageId);
  live.get(conversationId)?.step?.abort();
  options.changed?.(conversationId);
}

export function servedQueue(state: ServiceState, conversationId: string, queue: AssistantTurnQueue | undefined): AssistantTurnQueue | undefined {
  const sendNowId = state.sendNow.get(conversationId);
  return queue === undefined || sendNowId === undefined || !queue.items.some(item => item.messageId === sendNowId) ? queue : { ...queue, sendNowId };
}

export function clearQueueIntent(state: ServiceState, conversationId: string): void {
  state.sendNow.delete(conversationId);
  state.carries.delete(conversationId);
}

export function changeTurn(state: ServiceState, input: unknown, respond: Respond): AssistantTurnOperationResult {
  const { queueClosed, options, failure } = state;
  const parsed = AssistantTurnOperationSchema.safeParse(input);
  if (!parsed.success) return { state: "refused", code: "ASSISTANT_INVALID" };
  if (queueClosed) return { state: "refused", code: "ASSISTANT_UNAVAILABLE" };
  const operation = parsed.data, id = operation.operation === "enqueue" ? operation.request.conversationId : operation.conversationId;
  try {
    const history = options.history();
    if (operation.operation === "stop") stopAnswer(state, history, operation);
    else {
      if (operation.operation === "send-now") sendWaitingNow(state, history, operation);
      else changeQueue(state, history, operation, id);
      kickQueue(state, id, respond);
    }
    return { state: "updated" };
  } catch (error) { return { state: "refused", code: failure(error, new AbortController().signal) }; }
}
