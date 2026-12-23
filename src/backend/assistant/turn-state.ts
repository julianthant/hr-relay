import type { AssistantCallUsage } from "../../models/dashboard/assistant-usage.js";
import {
  AssistantM1RequestSchema, AssistantM1RespondEnvelopeSchema, AssistantReplySchema, type AssistantM1RespondEnvelope,
  ASSISTANT_FAILURES, type AssistantReplyPart, type AssistantFailureCode, type AssistantM1ConversationWire,
} from "../../models/dashboard/assistant.js";
import { type AssistantM1Acceptance, type AssistantQueuedTurn, AssistantHistoryRefusal } from "../storage/sqlite/assistant-history.js";
import { emitFaultWithCauses } from "../logs/debug-events.js";
import { AuthoritySourceClosureUnprovedError } from '../storage/source-closure.js';
import { z } from "zod";
import { ChatGptResourceClosureUnprovedError, ChatGptAccountError } from "../accounts/chatgpt-account-service.js";
import { SectionUnavailableError, TargetNotFoundError } from "../runs/commands/refusals.js";
import { PreflightAdmissionRefusal } from "../../rules/preflight/preflight-admission.js";
import { AssistantReferenceError, createAssistantReferences, maskOperatorText } from "./references.js";
import { AssistantAuthorizationError } from "./authorization.js";
import { AssistantToolRefusal, type AssistantProposalDraft } from "./plugins/plugin.js";
import { assistantProposalParts, changesFiles, isIncludeAnyway, isPlainYes, isTypedYes } from "./typed-proposals.js";
import { isChainRetry, type AssistantChains } from "./chains.js";
import { answersProposal, CHECK_MODEL_TEXT, createCheckMemory, planWorksheetCheck, PROPOSAL_ENDED, PROPOSED_MODEL_TEXT } from "./worksheet-check-plan.js";
import type { CheckStage } from "./worksheet-check-reply.js";
import type { AssistantM1ServiceOptions } from "./service.js";
import type { Carry } from "./turn-steering.js";

export const MAX_MODEL_CALLS = 8, MAX_TOOL_OUTPUT_BYTES = 16_000;
export class AssistantModelChangedError extends Error {}
export class AssistantProtocolError extends Error {}
export const closure = (error: unknown) => error instanceof ChatGptResourceClosureUnprovedError || error instanceof AuthoritySourceClosureUnprovedError;
export function toolRefusalCode(error: unknown): AssistantFailureCode | undefined {
  if (error instanceof AssistantToolRefusal) return error.code;
  if (error instanceof AssistantReferenceError) return error.reason === "reference-limit" ? "ASSISTANT_LIMIT" : "ASSISTANT_READ_STALE";
  if (error instanceof TargetNotFoundError || error instanceof SectionUnavailableError) return "ASSISTANT_READ_UNAVAILABLE";
  if (error instanceof AssistantAuthorizationError) return error.code;
  if (error instanceof PreflightAdmissionRefusal) return error.reason === "blocked" ? "RUN_START_READINESS_BLOCKED"
    : error.reason === "stale" || error.reason === "observation-changed" ? "RUN_START_READINESS_CHANGED" : "RUN_START_READINESS_UNAVAILABLE";
  return undefined;
}
export class AssistantInferenceFenceError extends ChatGptAccountError {
  constructor(readonly fence: unknown) { super("CHATGPT_ASSISTANT_REFUSED"); this.name = "AssistantInferenceFenceError"; }
}
export type Turn = Readonly<{ reason: AssistantFailureCode; refusalText?: string }> | Readonly<{ uncertain: true }> | Readonly<{ edit(): AssistantReplyPart }>
  | Readonly<{ joined: true }>
  | Readonly<{ modelText: string; parts: z.infer<typeof AssistantReplySchema>["parts"]; navigation?: z.infer<typeof AssistantReplySchema>["navigation"];
      assertCurrent(): void; rendered?(replyId: string): void; proposal?: AssistantProposalDraft; include?: AssistantProposalDraft["include"];
      chainId?: string; drafts?: Parameters<AssistantChains["issue"]>[1] }>;
export const startedSessionsText = (count: number) => `Started ${String(count)} read-only session(s)`;
type Accepted = Extract<AssistantM1Acceptance, { state: "accepted" }>;
export const proposalTurn = (proposal: AssistantProposalDraft, assertCurrent: () => void, sessionParts: readonly AssistantReplyPart[] = []): Turn => ({
  parts: [...sessionParts, ...assistantProposalParts(proposal)], proposal, assertCurrent,
  modelText: proposal.failure !== undefined ? "The proposal failed preflight."
    : proposal.rows.length === 0 ? "Every row was skipped as a duplicate."
      : `Prepared ${String(proposal.rows.length)} rows for typed yes.`,
});
export const noReply = (reason: AssistantFailureCode): AssistantM1RespondEnvelope => ({ kind: "result", result: { state: "no-reply", reason, canRetry: false, turn: null } });
export const repeated = (value: Extract<AssistantM1Acceptance, { state: "repeat" }>): AssistantM1RespondEnvelope => ({ kind: "delivery",
  receipt: { conversationId: value.acceptedTurn.conversationId, messageId: value.acceptedTurn.messageId, ordinal: value.ordinal,
    revision: value.revision, delivery: value.delivery }, acceptedTurn: value.acceptedTurn, usage: value.usage, history: { state: "observed" } });
function accountFailure(error: ChatGptAccountError): AssistantFailureCode | undefined {
  const mapped = { CHATGPT_USAGE_LIMIT: "ASSISTANT_USAGE_LIMIT", CHATGPT_PLAN_DISABLED: "ASSISTANT_PLAN_DISABLED",
    CHATGPT_ACCOUNT_EXPIRED: "ASSISTANT_ACCOUNT_EXPIRED", CHATGPT_ASSISTANT_REFUSED: "ASSISTANT_RESPONSE_REFUSED",
    CHATGPT_OCR_CANCELLED: "ASSISTANT_CANCELLED", CHATGPT_OCR_INCOMPLETE: "ASSISTANT_RESPONSE_INCOMPLETE",
    CHATGPT_OCR_FAILED: "ASSISTANT_RESPONSE_FAILED", CHATGPT_OCR_INVALID: "ASSISTANT_INVALID" } as const;
  for (const [code, reason] of Object.entries(mapped)) if (error.code === code) return reason;
  const parsed = z.enum(Object.keys(ASSISTANT_FAILURES) as [AssistantFailureCode, ...AssistantFailureCode[]]).safeParse(error.code);
  if (parsed.success) return parsed.data;
  return undefined;
}

function failureCode(options: AssistantM1ServiceOptions, error: unknown, signal: AbortSignal): AssistantFailureCode {
  if (error instanceof AssistantInferenceFenceError) return failureCode(options, error.fence, signal);
  if (closure(error)) return "CHATGPT_RESOURCE_CLOSURE_UNPROVED";
  if (signal.aborted) return "ASSISTANT_CANCELLED";
  if (error instanceof AssistantHistoryRefusal || error instanceof AssistantToolRefusal) return error.code;
  if (error instanceof AssistantReferenceError) return error.reason === "reference-limit" ? "ASSISTANT_LIMIT" : "ASSISTANT_READ_STALE";
  if (error instanceof AssistantModelChangedError) return "ASSISTANT_MODEL_CHANGED";
  if (error instanceof ChatGptAccountError) {
    const reason = accountFailure(error);
    if (reason !== undefined) return reason;
  }
  if (error instanceof AssistantProtocolError || error instanceof z.ZodError || error instanceof SyntaxError) return "ASSISTANT_INVALID";
  emitFaultWithCauses(options.debugEvents, undefined, error, { category: "http", area: "assistant-turn", reason: "unclassified-failure", code: "ASSISTANT_UNAVAILABLE" });
  return "ASSISTANT_UNAVAILABLE";
}

type LiveTurn = { readonly messageId: string; readonly controller: AbortController; readonly continues: readonly string[]; step?: AbortController | undefined };
export function serviceState(options: AssistantM1ServiceOptions) {
  const references = createAssistantReferences(), live = new Map<string, LiveTurn>();
  const steered = new Map<string, string>();
  const crossChecks = new Map<string, () => NonNullable<AssistantM1ConversationWire["crossCheck"]>>();
  const checks = createCheckMemory();
  const draining = new Set<Promise<void>>();
  const liveAnswers = new Map<string, string>();
  const operatorStop = Symbol('assistant-stop-turn');
  const atomic = options.atomic ?? (work => work());
  const skipped = new Map<string, Readonly<{ replyId: string; epoch: number; include: NonNullable<AssistantProposalDraft["include"]> }>>();
  const now = () => options.clock.now().toISOString();
  const answerCommand = (text: string) => options.proposals !== undefined && (isTypedYes(text) || isIncludeAnyway(text))
    || options.chains !== undefined && isChainRetry(text);
  const failure = (error: unknown, signal: AbortSignal) => failureCode(options, error, signal);
  return { options, references, live, steered, crossChecks, checks, draining, liveAnswers, operatorStop, atomic, skipped, now,
    answerCommand, failure, queueClosed: false, staging: false };
}

export type ServiceState = ReturnType<typeof serviceState>;
type Incoming = { request: z.output<typeof AssistantM1RequestSchema>; signal: AbortSignal; queued: AssistantQueuedTurn | undefined;
  controller: AbortController; accepted?: Accepted };
function turnOwner(state: ServiceState, incoming: Incoming) {
  const { options, now } = state;
  const { request, signal, queued, controller } = incoming;
  const { conversationId, messageId, approvalMode } = request;
  signal.throwIfAborted();
  const owner = { ...options.owner() };
  const assertOwner = () => {
    options.assertComposition?.();
    const current = options.owner(), { accepted } = incoming;
    if (current.profileId !== owner.profileId || current.epoch !== owner.epoch) throw new AssistantToolRefusal("ASSISTANT_CONTEXT_STALE");
    if (accepted !== undefined && (accepted.acceptedTurn.profileId !== owner.profileId || accepted.acceptedTurn.epoch !== owner.epoch)) throw new AssistantToolRefusal("ASSISTANT_CONTEXT_STALE");
  };
  const original = () => ({ conversationId, messageId, text: request.message, subjectRef: request.subjectRef ?? null, attachments: request.attachments ?? [],
    attachmentsLeftOut: request.attachmentsLeftOut, now: now() });
  assertOwner();
  const history = options.history();
  return { ...state, state, request, signal, controller, queued, conversationId, messageId, approvalMode, history, owner, assertOwner, original };
}

const latestMessage = ({ history, conversationId, now }: Pick<ReturnType<typeof turnOwner>, "history" | "conversationId" | "now">) =>
  history.conversation(conversationId, now())?.messages.findLast(message => message.payload.recording.kind !== "run-watch");

function plannedCheck(ctx: ReturnType<typeof turnOwner>) {
  const { options, checks, conversationId, history, now, owner, queued, request } = ctx;
  if (options.crossCheck === undefined) return undefined;
  const memory = checks.read(conversationId, owner);
  const answerable = memory?.proposal !== undefined && queued?.mayAnswer !== false && !changesFiles(request) && latestMessage(ctx)?.id === memory.proposal.replyId;
  const plan = planWorksheetCheck(request, memory, answerable);
  if (plan !== undefined || memory?.proposal !== undefined || !answersProposal(request.message)) return plan;
  const latest = history.replay(conversationId, history.nextOrdinal(conversationId, now()), now()).at(-1);
  return latest?.role === "assistant" && latest.modelText === PROPOSED_MODEL_TEXT ? { kind: "notice" as const, text: PROPOSAL_ENDED } : undefined;
}

function prepareRequest(ctx: ReturnType<typeof turnOwner>, incoming: Incoming) {
  const { queued, options, assertOwner, history, now, signal, references, conversationId, owner, request } = ctx;
  const selected = queued === undefined ? options.selectedModel() : { preference: queued.preference };
  const modelCurrent = () => { try { if ('assertCurrent' in selected) selected.assertCurrent(); } catch (error) { if (closure(error)) throw error; throw new AssistantModelChangedError(); } };
  const assertRetained = () => {
    assertOwner(); modelCurrent();
    if (incoming.accepted !== undefined && !history.sending(incoming.accepted, now())) throw new AssistantHistoryRefusal("ASSISTANT_CONVERSATION_STALE");
  };
  const assertCurrent = () => {
    signal.throwIfAborted(); assertRetained();
  };
  assertCurrent();
  const table = references.table(conversationId, owner, history.nextOrdinal(conversationId, now()));
  const check = plannedCheck(ctx);
  const masked = check === undefined ? table.assemble(() => maskOperatorText(request.message, table)) : CHECK_MODEL_TEXT;
  return { ...ctx, check, selected, modelCurrent, assertRetained, assertCurrent, table, masked };
}

function answerIntent(ctx: ReturnType<typeof prepareRequest>) {
  const { options, conversationId, queued, answerCommand, request, liveAnswers, messageId } = ctx;
  const open = options.proposals?.open(conversationId), shown = open?.snapshot;
  const files = changesFiles(request);
  const lostAnswer = queued !== undefined && !files && answerCommand(request.message) && liveAnswers.get(conversationId) !== messageId;
  const mayAnswer = queued?.mayAnswer !== false && !lostAnswer && !files;
  const retryChain = mayAnswer && isChainRetry(request.message);
  const typedYes = mayAnswer && options.proposals !== undefined && isTypedYes(request.message, shown);
  const includeAnyway = mayAnswer && options.proposals !== undefined && isIncludeAnyway(request.message);
  return { shown, lostAnswer, retryChain, typedYes, includeAnyway, files };
}

type ChatRow = AssistantM1ConversationWire["messages"][number];
function operatorText(row: ChatRow) {
  const [part] = row.payload.parts;
  return part?.kind === "text" && part.runs[0]?.kind === "plain" ? part.runs[0].text : undefined;
}

function joinedFileSource(messages: readonly ChatRow[], index: number) {
  const source = messages[index];
  if (source === undefined || changesFiles(source)) return index;
  for (let prior = index - 1; prior >= 0; prior--) {
    const row = messages[prior];
    if (row === undefined) break;
    if (row.role !== "operator") {
      if (row.payload.parts.every(part => part.kind === "session")) continue;
      break;
    }
    if (row.delivery !== "answered" || row.payload.recording.kind !== "accepted-turn" || row.payload.recording.acceptedTurn.proposalAnswer !== null) break;
    if (changesFiles(row)) return prior;
  }
  return index;
}

function choiceSource(ctx: ReturnType<typeof prepareRequest>, sourceId: string) {
  const { history, conversationId, now, options } = ctx;
  const messages = history.conversation(conversationId, now())?.messages.filter(row => row.payload.recording.kind !== "run-watch") ?? [];
  const closed = new Set(options.proposals?.marks(messages).filter(mark => mark.state === "superseded").map(mark => mark.messageId));
  return followChoices(messages, closed, sourceId, id => options.chains?.originalProposalSource(conversationId, id));
}

function followChoices(messages: readonly ChatRow[], closed: ReadonlySet<string>, sourceId: string, retrySource: (id: string) => string | undefined) {
  let index = messages.findIndex(row => row.id === sourceId);
  while (index >= 0) {
    index = joinedFileSource(messages, index);
    const row = messages[index];
    if (row?.role !== "operator") return undefined;
    const text = operatorText(row);
    if (text === undefined) return undefined;
    if (isChainRetry(text) && !changesFiles(row)) {
      const original = retrySource(row.id);
      index = messages.findIndex(candidate => candidate.id === original && candidate.ordinal < row.ordinal);
      continue;
    }
    if (!changesFiles(row) || !isPlainYes(text)) return row.id;
    const reply = messages[index - 1];
    if (reply?.payload.recording.kind !== "reply" || !closed.has(reply.id)) return undefined;
    const { acceptedMessageId } = reply.payload.recording;
    index = messages.findIndex(candidate => candidate.id === acceptedMessageId && candidate.ordinal < row.ordinal);
  }
  return undefined;
}

function replacementIntent({ files, shown }: ReturnType<typeof answerIntent>, ctx: ReturnType<typeof prepareRequest>) {
  const { message } = ctx.request;
  const yesWithFiles = files && shown !== undefined && isTypedYes(message);
  const pdfChoiceSource = yesWithFiles && isPlainYes(message) ? choiceSource(ctx, shown.sourceMessageId) : undefined;
  return { yesWithFiles, pdfChoiceSource };
}

function bindAnswer(ctx: ReturnType<typeof prepareRequest>) {
  const { conversationId, skipped, owner } = ctx;
  const intent = answerIntent(ctx);
  const { shown, typedYes, includeAnyway } = intent;
  const latest = typedYes || includeAnyway ? latestMessage(ctx) : undefined;
  const candidate = skipped.get(conversationId);
  const include = candidate !== undefined && candidate.replyId === latest?.id && candidate.epoch === owner.epoch ? candidate.include : undefined;
  const proposalAnswer = typedYes && shown !== undefined && latest?.id === shown.renderedMessageId
    ? { proposalId: shown.id, proposalRevision: shown.revision, renderedMessageId: shown.renderedMessageId, renderedDigest: shown.renderedDigest } : null;
  const failedReply = latest?.payload.recording.kind === "reply" && latest.payload.parts.some(part => part.kind === "text" && part.runs[0]?.kind === "failure");
  return { ...intent, ...replacementIntent(intent, ctx), include, proposalAnswer, failedReply };
}

export function acceptTurn(state: ServiceState, incoming: Incoming) {
  const ownerContext = turnOwner(state, incoming);
  const { history, original, owner, assertOwner, options, queued, conversationId, request, atomic } = ownerContext;
  const prior = history.repeat(original());
  if (prior !== undefined) {
    if (prior.acceptedTurn.profileId !== owner.profileId || prior.acceptedTurn.epoch !== owner.epoch) throw new AssistantToolRefusal("ASSISTANT_CONTEXT_STALE");
    assertOwner();
    return { repeat: AssistantM1RespondEnvelopeSchema.parse(repeated(prior)) };
  }
  const ctx = prepareRequest(ownerContext, incoming);
  const { masked } = ctx;
  const answer = bindAnswer(ctx);
  const { shown, proposalAnswer, retryChain } = answer;
  const { acceptance, priorChain } = atomic(() => {
    const acceptance = history.accept({ ...original(), expectedRevision: request.expectedRevision, modelText: masked, proposalAnswer,
      ...(queued === undefined ? {} : { queued: true as const }) });
    if (acceptance.state === "accepted" && shown !== undefined && proposalAnswer === null) {
      options.proposals?.supersede(conversationId);
      if (shown.chainSteps !== undefined) options.chains?.stopWaitingForAnswer(conversationId, shown.id);
    }
    const priorChain = retryChain || proposalAnswer !== null && shown?.chainSteps !== undefined ? options.chains?.latest(conversationId) : undefined;
    return { acceptance, priorChain };
  });
  if (acceptance.state === "repeat") return { repeat: AssistantM1RespondEnvelopeSchema.parse(repeated(acceptance)) };
  incoming.accepted = acceptance;
  return { stored: { ...ctx, ...answer, acceptance, priorChain } };
}

type StoredTurn = NonNullable<ReturnType<typeof acceptTurn>["stored"]>;
export function activeTurn(stored: StoredTurn, carry?: Carry) {
  const calls: (AssistantCallUsage | undefined)[] = [];
  const approvalMode = carry?.approvalMode === "ask" ? carry.approvalMode : stored.approvalMode;
  const pdfChoiceSource = changesFiles(stored.request) ? stored.pdfChoiceSource : carry?.pdfChoiceSource;
  return { ...stored, pdfChoiceSource, approvalMode, carry, calls, effectful: false, checkStage: "waiting" as CheckStage };
}

export type ActiveTurn = ReturnType<typeof activeTurn>;

export function beginTurn({ liveAnswers, steered, live, skipped, conversationId, messageId, controller, carry }: ActiveTurn): void {
  if (liveAnswers.get(conversationId) === messageId) liveAnswers.delete(conversationId);
  if (steered.get(conversationId) === messageId) steered.delete(conversationId);
  live.set(conversationId, { messageId, controller, continues: carry?.turns.map(turn => turn.messageId) ?? [] });
  skipped.delete(conversationId);
}
