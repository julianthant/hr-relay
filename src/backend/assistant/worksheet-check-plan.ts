import { ASSISTANT_CHATS_MAX, type AssistantWorksheetScope } from "../../models/dashboard/assistant.js";
import { checkFollowUp, mismatchesScope, namedCheckIntent, scopedCheckRequest, UNCLEAR_CHECK,
  type CheckFollowUp, type NamedCheckIntent, type ScopedCheckDetails } from "./worksheet-check-intent.js";
import type { WorksheetCheckOutcome } from "./worksheet-check.js";

export const CHECK_MODEL_TEXT = "The operator asked Relay for a worksheet check. Relay handles the wording and the rows locally.";
const NO_SCOPE = "Open the sheet in Spreadsheets and select or filter the rows first, or name the worksheet in your request. Then ask again.";
const SCOPE_MISMATCH = "The captured rows do not match what you asked for. Select, filter or clear the selection in the sheet to capture the requested rows, then ask again.";

export type RetainedCheck = Readonly<{ outcome: WorksheetCheckOutcome; checkedAt: string }>;
export type CheckMemory = Readonly<{ scope: AssistantWorksheetScope; details: ScopedCheckDetails; result?: RetainedCheck }>;
export type CheckPlan = Readonly<{ kind: "notice"; text: string }>
  | Readonly<{ kind: "named"; intent: NamedCheckIntent; scope: AssistantWorksheetScope | undefined }>
  | Readonly<{ kind: "scoped"; scope: AssistantWorksheetScope; details: ScopedCheckDetails }>
  | Readonly<{ kind: "follow-up"; question: CheckFollowUp; result: RetainedCheck }>;

export function planWorksheetCheck({ message, worksheet }: Readonly<{ message: string; worksheet?: AssistantWorksheetScope | undefined }>,
  memory: CheckMemory | undefined): CheckPlan | undefined {
  const intent = namedCheckIntent(message);
  if (intent === "unclear") return { kind: "notice", text: UNCLEAR_CHECK };
  if (intent !== undefined) return { kind: "named", intent, scope: worksheet };
  const result = memory?.result, question = result === undefined ? undefined : checkFollowUp(message, result.outcome.source);
  if (result !== undefined && question !== undefined) return { kind: "follow-up", question, result };
  return planScopedCheck(message, worksheet, memory);
}

function planScopedCheck(message: string, worksheet: AssistantWorksheetScope | undefined, memory: CheckMemory | undefined): CheckPlan | undefined {
  const request = scopedCheckRequest(message, memory === undefined ? undefined : { details: memory.details, pending: memory.result === undefined });
  if (request === undefined) return undefined;
  if (request === "unclear") return { kind: "notice", text: UNCLEAR_CHECK };
  const { kind, details } = request;
  if (kind === "answer" && memory !== undefined) return { kind: "scoped", scope: memory.scope, details };
  const scope = kind === "follow-up" ? worksheet ?? memory?.scope : worksheet;
  if (scope === undefined) return details.document === undefined ? undefined : { kind: "notice", text: NO_SCOPE };
  if (mismatchesScope(message, scope)) return { kind: "notice", text: SCOPE_MISMATCH };
  return { kind: "scoped", scope, details };
}

type Owner = Readonly<{ profileId: string; epoch: number }>;
export function createCheckMemory() {
  const chats = new Map<string, Readonly<{ owner: Owner; memory: CheckMemory }>>();
  return Object.freeze({
    read(conversationId: string, owner: Owner): CheckMemory | undefined {
      const held = chats.get(conversationId);
      return held?.owner.profileId === owner.profileId && held.owner.epoch === owner.epoch ? held.memory : undefined;
    },
    retain(conversationId: string, owner: Owner, memory: CheckMemory): void {
      chats.delete(conversationId);
      const oldest = chats.keys().next().value;
      if (oldest !== undefined && chats.size >= ASSISTANT_CHATS_MAX) chats.delete(oldest);
      chats.set(conversationId, { owner, memory });
    },
    clear(conversationId: string): void { chats.delete(conversationId); },
  });
}
