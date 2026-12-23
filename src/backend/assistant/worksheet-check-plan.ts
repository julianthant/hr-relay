import { ASSISTANT_CHATS_MAX, type AssistantM1ConversationView, type AssistantProposalMark, type AssistantReplyPart, type AssistantWorksheetScope } from "../../models/dashboard/assistant.js";
import type { AssistantM1HistoryRepository } from "../storage/sqlite/assistant-history.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { acceptedAnswer, isPlainYes, isTypedYes } from "./typed-proposals.js";
import { checkFollowUp, namedCheckIntent, scopedCheckRequest, UNCLEAR_CHECK,
  type CheckFollowUp, type NamedCheckIntent, type ScopedCheckDetails } from "./worksheet-check-intent.js";
import type { WorksheetCheckOutcome } from "./worksheet-check.js";

export const CHECK_MODEL_TEXT = "The operator asked Relay for a worksheet check. Relay handles the wording and the rows locally.";
export const PROPOSED_MODEL_TEXT = "Relay asked the operator to confirm a worksheet check. It has not started.";
export const PROPOSAL_ENDED = "That worksheet check is no longer waiting for a yes, so I checked nothing. Ask again to get a new proposal.";
const NO_SCOPE = "Open the sheet in Spreadsheets and select or filter the rows first, or name the worksheet in your request. Then ask again.";
const CAPTURE_CHANGED = "The rows shown in the sheet changed after I asked, so I checked nothing. Ask again to check the rows shown now.";

export type RetainedCheck = Readonly<{ outcome: WorksheetCheckOutcome; checkedAt: string }>;
type CheckProposal = Readonly<{ replyId: string; capture: AssistantWorksheetScope | "named" | undefined }>;
export type CheckMemory = Readonly<{ scope: AssistantWorksheetScope; details: ScopedCheckDetails; pending: boolean;
  proposal?: CheckProposal; result?: RetainedCheck | undefined }>;
export type CheckPlan = Readonly<{ kind: "notice"; text: string }>
  | Readonly<{ kind: "named"; intent: NamedCheckIntent; scope: AssistantWorksheetScope | undefined }>
  | Readonly<{ kind: "scoped" | "confirmed"; scope: AssistantWorksheetScope; details: ScopedCheckDetails }>
  | Readonly<{ kind: "follow-up"; question: CheckFollowUp; result: RetainedCheck }>;

export const answersProposal = (message: string): boolean => isTypedYes(message) || /^\s*yes\b/iu.test(message);

export function planWorksheetCheck({ message, worksheet }: Readonly<{ message: string; worksheet?: AssistantWorksheetScope | undefined }>,
  memory: CheckMemory | undefined, answerable = false): CheckPlan | undefined {
  if (answerable && memory?.proposal !== undefined && isPlainYes(message)) return planAnswer(memory, memory.proposal, worksheet, "confirmed");
  const plan = planRequest(message, worksheet, memory);
  return plan === undefined && answerable && memory?.proposal !== undefined && answersProposal(message)
    ? planAnswer(memory, memory.proposal, worksheet, "scoped") : plan;
}

function planAnswer({ scope, details }: CheckMemory, { capture }: CheckProposal, worksheet: AssistantWorksheetScope | undefined,
  kind: "scoped" | "confirmed"): CheckPlan {
  const same = (known: AssistantWorksheetScope | undefined) => known !== undefined && canonicalJsonStringify(known) === canonicalJsonStringify(worksheet ?? null);
  if (worksheet !== undefined && capture !== "named" && !same(capture) && !same(scope)) return { kind: "notice", text: CAPTURE_CHANGED };
  return { kind, scope, details };
}

export function asksForCheck(message: string, memory: CheckMemory | undefined): boolean {
  const result = memory?.result;
  return namedCheckIntent(message) !== undefined || scopedCheckRequest(message, memory) !== undefined
    || result !== undefined && checkFollowUp(message, result.outcome.source) !== undefined;
}

function planRequest(message: string, worksheet: AssistantWorksheetScope | undefined, memory: CheckMemory | undefined): CheckPlan | undefined {
  const intent = namedCheckIntent(message);
  if (intent === "unclear") return { kind: "notice", text: UNCLEAR_CHECK };
  if (intent !== undefined) return { kind: "named", intent, scope: worksheet };
  const request = scopedCheckRequest(message, memory);
  if (memory !== undefined && typeof request === "object" && request.kind === "answer") return { kind: "scoped", scope: memory.scope, details: request.details };
  const result = memory?.result, question = result === undefined ? undefined : checkFollowUp(message, result.outcome.source);
  if (result !== undefined && question !== undefined) return { kind: "follow-up", question, result };
  if (request === "unclear") return { kind: "notice", text: UNCLEAR_CHECK };
  return request === undefined ? undefined : planScope(request.details, worksheet, request.kind === "follow-up" ? memory : undefined);
}

function planScope(details: ScopedCheckDetails, worksheet: AssistantWorksheetScope | undefined, memory: CheckMemory | undefined): CheckPlan | undefined {
  const scope = worksheet ?? memory?.scope;
  if (scope === undefined) return details.document === undefined ? undefined : { kind: "notice", text: NO_SCOPE };
  return { kind: "scoped", scope, details };
}

const saysYes = ([part]: readonly AssistantReplyPart[]) => part?.kind === "text" && part.runs[0]?.kind === "plain" && isPlainYes(part.runs[0].text);
const lostFile = ({ payload: { recording } }: AssistantM1ConversationView["messages"][number]) =>
  recording.kind === "accepted-turn" && recording.acceptedTurn.attachmentsLeftOut === true;

function checkProposalMarks({ messages }: Pick<AssistantM1ConversationView, "messages">, recorded: ReturnType<AssistantM1HistoryRepository["replay"]>,
  openReplyId: string | undefined): AssistantProposalMark[] {
  const proposing = new Set(recorded.flatMap(({ modelText, messageId }, index) =>
    messageId !== undefined && modelText === CHECK_MODEL_TEXT && recorded[index + 1]?.modelText === PROPOSED_MODEL_TEXT ? [messageId] : []));
  const said = messages.filter(message => message.payload.recording.kind !== "run-watch");
  return said.flatMap(({ id, payload: { recording } }, index): AssistantProposalMark[] => {
    if (recording.kind !== "reply" || !proposing.has(recording.acceptedMessageId)) return [];
    const next = said.at(index + 1);
    const mark = { messageId: id, from: 0 };
    if (next === undefined) return [{ ...mark, state: id === openReplyId ? "open" : "superseded" }];
    const answer = next.role === "operator" && !lostFile(next) && saysYes(next.payload.parts) ? acceptedAnswer(next) : undefined;
    return [answer === undefined ? { ...mark, state: "superseded" } : { ...mark, state: "answered", answer }];
  });
}

type Owner = Readonly<{ profileId: string; epoch: number }>;
type ProposalSources = Readonly<{ crossCheck?: unknown; owner: () => Owner; proposals?: { marks(messages: AssistantM1ConversationView["messages"]): AssistantProposalMark[] } }>;

export function servedProposals({ crossCheck, owner, proposals }: ProposalSources, checks: Pick<ReturnType<typeof createCheckMemory>, "read">,
  { id, view, history, instant }: Readonly<{ id: string; view: AssistantM1ConversationView; history: AssistantM1HistoryRepository; instant: string }>): { proposals?: AssistantProposalMark[] } {
  const marks = proposals?.marks(view.messages) ?? [];
  if (crossCheck !== undefined) {
    marks.push(...checkProposalMarks(view, history.replay(id, history.nextOrdinal(id, instant), instant), checks.read(id, owner())?.proposal?.replyId));
  }
  return marks.length === 0 ? {} : { proposals: marks };
}

export function createCheckMemory() {
  const chats = new Map<string, Readonly<{ owner: Owner; memory: CheckMemory }>>();
  const read = (conversationId: string, owner: Owner): CheckMemory | undefined => {
    const held = chats.get(conversationId);
    return held?.owner.profileId === owner.profileId && held.owner.epoch === owner.epoch ? held.memory : undefined;
  };
  return Object.freeze({
    read,
    retain(conversationId: string, owner: Owner, memory: CheckMemory): void {
      const result = memory.result ?? read(conversationId, owner)?.result;
      chats.delete(conversationId);
      const oldest = chats.keys().next().value;
      if (oldest !== undefined && chats.size >= ASSISTANT_CHATS_MAX) chats.delete(oldest);
      chats.set(conversationId, { owner, memory: { ...memory, result } });
    },
    clear(conversationId: string): void { chats.delete(conversationId); },
  });
}
