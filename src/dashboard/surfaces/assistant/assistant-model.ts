import { ERROR_CATALOG } from '../../../models/failures/error-catalog.js';
import { ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND } from '../../../models/dashboard/assistant.js';
import type {
  AssistantApprovalMode, AssistantFailureCode, AssistantM1ConversationWire, AssistantReplyPart,
  AssistantScreen, AssistantSessionView, AssistantTurnQueue, AssistantWorksheetScope,
} from '../../../models/dashboard/assistant.js';
import type { AssistantOrigin } from './assistant-origin-model.js';
import type { ReplyProposal } from './assistant-reply-parts-model.js';

export type AssistantHistoryState = 'loading' | 'failed' | 'notice' | 'ready';
export function assistantHistoryState(loading: boolean, notice: string | undefined): AssistantHistoryState {
  if (loading) return 'loading';
  if (notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) return 'failed';
  return notice ? 'notice' : 'ready';
}
export const ASSISTANT_UNKNOWN_NOTICE = ERROR_CATALOG.ASSISTANT_OUTCOME_UNKNOWN.text;
interface AssistantSource {
  readonly id: string;
  readonly title: string;
  readonly url?: string;
  readonly excerpt: string;
  readonly version: string;
}

export interface AssistantMessage {
  readonly id: string;
  readonly role: 'operator' | 'assistant';
  readonly text: string;
  readonly parts?: readonly AssistantReplyPart[];
  readonly proposal?: ReplyProposal;
  readonly sources?: readonly AssistantSource[];
  readonly code?: AssistantFailureCode;
  readonly attachments?: readonly { readonly id: string; readonly name: string }[];
  readonly origin?: AssistantOrigin;
}

export type AssistantTurn =
  | { readonly state: 'idle' }
  | { readonly state: 'waiting' | 'failed' | 'cancelled' | 'unknown'; readonly requestId: number; readonly prompt: string; readonly staged?: readonly string[]; readonly approvalMode?: AssistantApprovalMode;
      readonly messageId?: string; readonly screen?: AssistantScreen; readonly subjectRef?: string; readonly origin?: AssistantOrigin;
      readonly worksheet?: AssistantWorksheetScope; readonly attachmentsLeftOut?: true };

export interface AssistantState {
  readonly draft: string;
  readonly messages: readonly AssistantMessage[];
  readonly turn: AssistantTurn;
  readonly sequence: number;
  readonly restored?: boolean;
  readonly sessions?: readonly AssistantSessionView[];
  readonly turnQueue?: AssistantTurnQueue;
  readonly queuedOrigins?: Readonly<Record<string, AssistantOrigin>>;
  readonly crossCheck?: AssistantM1ConversationWire["crossCheck"];
}

export type AssistantAction =
  | { readonly type: 'edit'; readonly value: string }
  | { readonly type: 'send'; readonly attachments?: readonly { readonly id: string; readonly name: string }[]; readonly staged?: readonly string[];
      readonly messageId?: string; readonly approvalMode?: AssistantApprovalMode; readonly screen?: AssistantScreen;
      readonly subjectRef?: string; readonly origin?: AssistantOrigin; readonly worksheet?: AssistantWorksheetScope; readonly attachmentsLeftOut?: true }
  | { readonly type: 'retry' | 'cancel' | 'new-chat' }
  | { readonly type: 'settle'; readonly requestId: number; readonly message: AssistantMessage }
  | { readonly type: 'fail' | 'uncertain'; readonly requestId: number };

export function sessionRunIds(state: AssistantState): string {
  return state.messages.flatMap(message => message.parts?.flatMap(part => part.kind === 'session' ? [part.runId] : []) ?? []).join(',');
}

function awaitsReply(turn: AssistantTurn, requestId: number): turn is Exclude<AssistantTurn, { state: 'idle' }> {
  return turn.state === 'waiting' && turn.requestId === requestId;
}

function retryTurn(state: AssistantState): AssistantState {
  const turn = state.turn;
  if (turn.state !== 'failed' || state.draft !== turn.prompt) return state;
  const requestId = state.sequence + 1;
  return { ...state, sequence: requestId, turn: { ...turn, state: 'waiting', requestId } };
}

const sentInput = ({ worksheet, attachmentsLeftOut }: Extract<AssistantAction, { type: 'send' }>) =>
  ({ ...(worksheet === undefined ? {} : { worksheet }), ...(attachmentsLeftOut && { attachmentsLeftOut }) });

function sendTurn(state: AssistantState, action: Extract<AssistantAction, { type: 'send' }>): AssistantState {
  const turn = state.turn;
  if (!state.draft.trim() || turn.state === 'waiting' || turn.state === 'unknown') return state;
  const requestId = state.sequence + 1;
  const { attachments, staged, messageId, approvalMode, screen, subjectRef, origin } = action;
  return {
    ...state, sequence: requestId,
    messages: [...state.messages, {
      id: `operator-${requestId}`, role: 'operator', text: state.draft,
      ...(attachments?.length ? { attachments } : {}),
      ...(origin === undefined ? {} : { origin }),
    }],
    turn: {
      state: 'waiting', requestId, prompt: state.draft, ...(staged?.length ? { staged } : {}),
      ...(messageId === undefined ? {} : { messageId }), ...(approvalMode === undefined ? {} : { approvalMode }),
      ...(screen === undefined ? {} : { screen }), ...(subjectRef === undefined ? {} : { subjectRef }),
      ...(origin === undefined ? {} : { origin }), ...sentInput(action),
    },
  };
}

function settleTurn(state: AssistantState, action: Extract<AssistantAction, { type: 'settle' }>): AssistantState {
  const turn = state.turn;
  if (!awaitsReply(turn, action.requestId)) return state;
  const message = action.message.origin !== undefined || turn.origin === undefined ? action.message : { ...action.message, origin: turn.origin };
  return { ...state, messages: [...state.messages, message], turn: { state: 'idle' } };
}

export function assistantReducer(state: AssistantState, action: AssistantAction): AssistantState {
  const turn = state.turn;
  switch (action.type) {
    case 'new-chat':
      return { draft: '', messages: [], sequence: state.sequence, turn: { state: 'idle' } };
    case 'edit':
      return { ...state, draft: action.value };
    case 'send':
      return sendTurn(state, action);
    case 'retry':
      return retryTurn(state);
    case 'settle':
      return settleTurn(state, action);
    case 'uncertain':
      return awaitsReply(turn, action.requestId) ? { ...state, turn: { ...turn, state: 'unknown' } } : state;
    case 'fail':
      return awaitsReply(turn, action.requestId) ? { ...state, turn: { ...turn, state: 'failed' } } : state;
    case 'cancel':
      return turn.state === 'waiting' || turn.state === 'failed' ? { ...state, turn: { ...turn, state: 'cancelled' } } : state;
  }
}

export function assistantSetupCommand(text: string): 'model' | undefined {
  text = text.trim();
  if (text === ASSISTANT_MODEL_COMMAND || text.startsWith(ASSISTANT_MODEL_COMMAND + ' ')) return 'model';
  return undefined;
}
