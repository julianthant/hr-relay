import type { AssistantInferenceResult, AssistantInputItem } from "../../models/dashboard/assistant.js";
import { AssistantHistoryRefusal } from "../storage/sqlite/assistant-history.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { ServerReplyBinding } from "./replies.js";
import { separationsCrossCheckIntent } from "./separations-cross-check.js";
import { closure, type ActiveTurn, type Turn } from "./turn-state.js";
import { asksForCheck } from "./worksheet-check-plan.js";
import type { ToolOutcome, Tools } from "./model-turn.js";

export type Carry = Readonly<{
  from: readonly string[];
  model: string;
  input: readonly AssistantInputItem[];
  textBytes: number;
  outcomes: ReadonlyMap<string, ToolOutcome>;
  startedLinks: ReadonlyMap<string, ServerReplyBinding>;
}>;

const WITHDRAWN = canonicalJsonStringify({ status: "withdrawn", text: "A new message arrived before the operator saw this. Do it again only if it is still wanted." });

export const carriedInput = (carry: Carry, model: string): readonly AssistantInputItem[] =>
  carry.model === model ? carry.input : carry.input.filter(item => !("type" in item) || item.type !== "reasoning");

function takesOwnAnswer({ options, checks, conversationId, owner, answerCommand }: ActiveTurn, message: string): boolean {
  return answerCommand(message) || options.crossCheck !== undefined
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

export function messageWaits(ctx: ActiveTurn, step: number): boolean {
  const { conversationId, sendNow, carry } = ctx, waiting = firstWaiting(ctx);
  if (waiting.state !== "message") return false;
  return sendNow.has(conversationId) || (step > 0 || carry !== undefined) && !takesOwnAnswer(ctx, waiting.message);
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

export function yieldToMessage(tools: Tools): Turn {
  const { ctx, assertAuthority, input, outcomes, unshown, startedLinks, sessionParts, textBytes } = tools;
  assertAuthority();
  const carry: Carry = {
    from: [...ctx.carry?.from ?? [], ctx.messageId], model: ctx.selected.preference.slug, textBytes, startedLinks,
    input: input.slice(1).map(item => "type" in item && item.type === "function_call_output" && unshown.has(item.call_id) ? { ...item, output: WITHDRAWN } : item),
    outcomes: new Map([...outcomes].filter(([, outcome]) => outcome.starts === true && (outcome.code === undefined || outcome.code === "ASSISTANT_UNKNOWN_NOT_REPLAYABLE"))),
  };
  if (sessionParts.length === 0) return { carry, assertCurrent: assertAuthority };
  return { carry, assertCurrent: assertAuthority, parts: [...sessionParts], modelText: `Started ${String(sessionParts.length)} read-only session(s).` };
}
