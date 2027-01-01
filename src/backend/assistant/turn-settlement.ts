import { randomUUID } from "node:crypto";
import { aggregateAssistantUsage } from "../../models/dashboard/assistant-usage.js";
import {
  ASSISTANT_M1_READ_RETRY_FAILURES, AssistantReplySchema,
  type AssistantM1RespondEnvelope, type AssistantReceipt, ASSISTANT_FAILURES, type AssistantReplyPart,
  ASSISTANT_CHATS_MAX, type AssistantFailureCode,
} from "../../models/dashboard/assistant.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { canAnswerProposal } from "./typed-proposals.js";
import { AssistantHistoryRefusal } from "../storage/sqlite/assistant-history.js";
import { stoppedCheckReply } from "./worksheet-check-reply.js";
import { AssistantProtocolError, closure, toolRefusalCode, repeated, startedSessionsText, type Turn, type ActiveTurn } from "./turn-state.js";

function turnReply(outcome: Turn, id: string, queued: boolean) {
  if ("parts" in outcome) return { id, kind: "answer" as const, parts: outcome.parts, modelText: outcome.modelText,
    ...(queued && outcome.navigation !== undefined ? { navigation: outcome.navigation } : {}) };
  if ("reason" in outcome && outcome.refusalText !== undefined) {
    const text = outcome.refusalText;
    const parts: AssistantReplyPart[] = [{ kind: "text", runs: [{ kind: "plain", text }] }];
    return { id, kind: "answer" as const, modelText: text, parts };
  }
  return undefined;
}
function settlement(ctx: ActiveTurn, turn: Turn) {
  const { calls, acceptance: attempt, assertOwner, history, original, conversationId, messageId, failure, signal } = ctx;
  const usage = aggregateAssistantUsage(calls);
  const chainPreview = "parts" in turn && turn.chainId !== undefined && turn.drafts?.[0] !== undefined
    ? { id: turn.chainId, stepId: turn.drafts[0].stepId } : undefined;
  if ("parts" in turn) {
    try {
      turn.assertCurrent();
      const reply = AssistantReplySchema.safeParse({ parts: turn.parts, acceptedTurn: attempt.acceptedTurn, usage,
        ...(turn.navigation === undefined ? {} : { navigation: turn.navigation }) });
      if (!reply.success) turn = { reason: reply.error.issues.some(issue => issue.message === "assistant-reply-budget-exceeded") ? "ASSISTANT_LIMIT" : "ASSISTANT_INVALID" };
    } catch (error) { turn = { reason: failure(error, signal) }; }
  }
  if ("reason" in turn && ctx.check?.kind === "confirmed") {
    turn = { ...stoppedCheckReply(ctx.checkStage, turn.reason, turn.refusalText), assertCurrent: assertOwner };
  }
  let observedRevision = attempt.revision;
  let settled = false;
  const readback = () => {
    assertOwner();
    const stored = history.repeat(original());
    if (stored === undefined || canonicalJsonStringify(stored.acceptedTurn) !== canonicalJsonStringify(attempt.acceptedTurn)) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
    observedRevision = stored.revision;
    return stored;
  };
  const unavailable = (code: AssistantFailureCode): AssistantM1RespondEnvelope => ({ kind: "delivery", acceptedTurn: attempt.acceptedTurn, usage,
    receipt: { conversationId, messageId, ordinal: attempt.ordinal, revision: observedRevision, delivery: "delivery-unknown" }, history: { state: "unavailable", code } });
  return { ctx, turn, usage, attempt, chainPreview, readback, unavailable,
    get settled() { return settled; }, markSettled(revision: number) {
      settled = true;
      observedRevision = revision;
    } };
}

type Settlement = ReturnType<typeof settlement>;

function issueProposals(state: Settlement, outcome: Turn, reply: ReturnType<typeof turnReply>, settledRevision: number) {
  const { options, conversationId, messageId } = state.ctx;
  if (reply !== undefined && "parts" in outcome && outcome.proposal !== undefined && canAnswerProposal(outcome.proposal))
    options.proposals?.issue(outcome.proposal, { conversationId, renderedMessageId: reply.id, sourceMessageId: messageId, revision: settledRevision });
  if (reply !== undefined && "parts" in outcome && outcome.chainId !== undefined && outcome.drafts !== undefined)
    options.chains?.issue(outcome.chainId, outcome.drafts, { conversationId, renderedMessageId: reply.id, sourceMessageId: messageId, revision: settledRevision });
}

function recordReply(state: Settlement, outcome: Turn, replyId: string) {
  const { ctx, usage, attempt, chainPreview } = state;
  const { queued, atomic, history, now, options } = ctx;
  let reason = "reason" in outcome ? outcome.reason : undefined;
  const revision = atomic(() => {
    let reply = turnReply(outcome, replyId, queued !== undefined);
    if ("edit" in outcome) {
      try {
        reply = { id: replyId, kind: "answer", parts: [outcome.edit()], modelText: "Applied the requested edit." };
      } catch (error) {
        reason = toolRefusalCode(error);
        if (reason === undefined) throw error;
      }
    }
    const settledRevision = history.settle(attempt, { delivery: "uncertain" in outcome ? "delivery-unknown" : reason === undefined ? "answered" : "refused",
      usage, ...(reason === undefined ? {} : { code: reason }), ...(reply === undefined ? {} : { reply }) }, now());
    if (settledRevision === undefined) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
    if (chainPreview !== undefined && reply === undefined) {
      const text = reason === "ASSISTANT_LIMIT" ? "The proposal was too large to review."
        : reason === undefined ? "The proposal could not be recorded." : ASSISTANT_FAILURES[reason];
      options.chains?.refusePreview(chainPreview.id, chainPreview.stepId, text);
    }
    issueProposals(state, outcome, reply, settledRevision);
    return settledRevision;
  });
  state.markSettled(revision);
  return reason;
}

const storedWithoutReply = (outcome: Turn) => "uncertain" in outcome || "joined" in outcome;

function retainForNext(ctx: ActiveTurn, outcome: Turn, replyId: string) {
  const { skipped, conversationId, owner } = ctx;
  const includeSkipped = "parts" in outcome ? outcome.include ?? outcome.proposal?.include : undefined;
  if (includeSkipped !== undefined) {
    const oldest = skipped.keys().next().value;
    if (oldest !== undefined && skipped.size >= ASSISTANT_CHATS_MAX) skipped.delete(oldest);
    skipped.set(conversationId, { replyId, epoch: owner.epoch, include: includeSkipped });
  }
}

function settle(state: Settlement, outcome: Turn): AssistantM1RespondEnvelope {
  const { ctx, readback } = state;
  const { assertOwner, conversationId, messageId, history, now, effectful } = ctx;
  assertOwner();
  const replyId = randomUUID();
  const reason = recordReply(state, outcome, replyId);
  retainForNext(ctx, outcome, replyId);
  if ("parts" in outcome) outcome.rendered?.(replyId);
  const stored = readback();
  if (storedWithoutReply(outcome)) return repeated(stored);
  if (stored.usage.state === "pending") throw new AssistantProtocolError("assistant-settled-usage-missing");
  const receipt: AssistantReceipt = { conversationId, messageId, ordinal: stored.ordinal, revision: stored.revision, delivery: stored.delivery };
  if (reason !== undefined) {
    const canRetry = !effectful && ASSISTANT_M1_READ_RETRY_FAILURES.some(code => code === reason);
    return { kind: "result", receipt, result: { state: "no-reply", reason, canRetry, turn: { acceptedTurn: stored.acceptedTurn, usage: stored.usage } } };
  }
  const view = history.conversation(conversationId, now()), row = view?.messages.find(message => message.id === replyId);
  if (row?.payload.recording.kind !== "reply" || row.payload.recording.acceptedMessageId !== messageId) throw new AssistantProtocolError("assistant-reply-readback-missing");
  const navigation = "parts" in outcome ? outcome.navigation : undefined;
  return { kind: "result", receipt, result: { state: "answered", reply: AssistantReplySchema.parse({ parts: row.payload.parts, acceptedTurn: stored.acceptedTurn, usage: stored.usage,
    ...(navigation === undefined ? {} : { navigation }) }) } };
}

function storeTurn(state: Settlement): AssistantM1RespondEnvelope {
  const { turn, unavailable } = state;
  const { failure, signal } = state.ctx;
  let envelope: AssistantM1RespondEnvelope;
  try { envelope = settle(state, turn); }
  catch (error) {
    if (state.settled) envelope = unavailable(closure(error) ? "CHATGPT_RESOURCE_CLOSURE_UNPROVED" : "ASSISTANT_HISTORY_UNAVAILABLE");
    else try {
      const budgetRefusal = error instanceof AssistantHistoryRefusal && ["ASSISTANT_CHAT_FULL", "ASSISTANT_HISTORY_FULL"].includes(error.code);
      const reason = !budgetRefusal ? undefined : "reason" in turn && turn.refusalText !== undefined ? turn.reason : error.code;
      envelope = settle(state, reason === undefined ? { uncertain: true } : { reason });
    } catch (unavailableError) { envelope = unavailable(closure(error) ? "CHATGPT_RESOURCE_CLOSURE_UNPROVED" : failure(unavailableError, signal)); }
  }
  return envelope;
}

export function settleTurn(ctx: ActiveTurn, outcome: Turn) {
  if ((ctx.yesWithFiles || ctx.carry?.closedProposal) && "parts" in outcome) {
    const parts = [...outcome.parts];
    parts.splice(parts[0]?.kind === "plan" ? 1 : 0, 0, { kind: "text", runs: [{ kind: "plain", text: "Nothing was started." }] });
    outcome = { ...outcome, parts };
  }
  const state = settlement(ctx, outcome);
  return { usage: state.usage, envelope: storeTurn(state) };
}

export type SettledTurn = ReturnType<typeof settleTurn>;

export function settleJoined(ctx: ActiveTurn, sessions: readonly AssistantReplyPart[], assertCurrent: () => void): SettledTurn {
  const state = settlement(ctx, sessions.length === 0 ? { joined: true }
    : { parts: [...sessions], modelText: `${startedSessionsText(sessions.length)}.`, assertCurrent });
  if ("reason" in state.turn) throw new AssistantToolRefusal(state.turn.reason);
  return { usage: state.usage, envelope: settle(state, state.turn) };
}
