import { z } from "zod";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import { AssistantTurnUsageSchema } from "../assistant-usage.js";
import {
  AssistantAcceptedTurnSchema, AssistantDeliverySchema, AssistantMessageKindSchema,
  AssistantStoredMessageSchema, AssistantTurnQueueSchema,
} from "./edits.js";
import { ASSISTANT_START_ROWS_MAX, AssistantProposalStepSchema } from "./proposals.js";
import { FailureCode, ReplyLabelSchema } from "./vocabulary.js";
import {
  ASSISTANT_MESSAGES_MAX, AssistantMessageRecordSchema, AssistantConversationViewSchema,
  AssistantReceiptSchema,
} from "./conversation-history.js";
import {
  ReplyTextSchema, AssistantRunDataTargetSchema, AssistantDataTargetSchema, AssistantSessionPartSchema,
  AssistantPlanStepStateSchema, replyByteLimit, AssistantReplyPartsSchema, AssistantReplySchema,
  AssistantSessionViewSchema,
} from "./reply-parts.js";

const AssistantUnrecordedPartsSchema = z.union([
  z.tuple([]),
  z.tuple([z.strictObject({ kind: z.literal("text"), runs: z.tuple([z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema })]) })]),
]);
export const AssistantM1MessagePayloadSchema = z.union([
  z.strictObject({ parts: AssistantUnrecordedPartsSchema, recording: z.strictObject({ kind: z.literal("unrecorded"), usage: z.strictObject({ state: z.literal("unrecorded") }) }) }),
  z.strictObject({ parts: z.tuple([z.strictObject({ kind: z.literal("text"), runs: z.tuple([
    z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema }),
    z.strictObject({ kind: z.literal("link"), label: ReplyLabelSchema, target: AssistantRunDataTargetSchema }),
  ]) })]), recording: z.strictObject({ kind: z.literal("run-watch") }) }),
  z.strictObject({ parts: AssistantReplyPartsSchema, recording: z.strictObject({ kind: z.literal("accepted-turn"), acceptedTurn: AssistantAcceptedTurnSchema,
    usage: z.union([z.strictObject({ state: z.literal("pending") }), AssistantTurnUsageSchema]),
  }) }),
  z.strictObject({ parts: AssistantReplyPartsSchema, recording: z.strictObject({ kind: z.literal("reply"), acceptedMessageId: z.uuid(), navigation: AssistantDataTargetSchema.optional() }) }),
]).refine(payload => new TextEncoder().encode(JSON.stringify(payload)).byteLength <= replyByteLimit(payload.parts), "assistant-message-payload-budget-exceeded");
export type AssistantM1MessagePayload = z.infer<typeof AssistantM1MessagePayloadSchema>;

const { text: _m1Text, ...M1MessageFields } = AssistantMessageRecordSchema.shape;
export const AssistantM1MessageRecordSchema = z.strictObject({ ...M1MessageFields, payload: AssistantM1MessagePayloadSchema }).superRefine((row, context) => {
  if ((row.kind === "inert") !== (row.modelText === null)
    || (row.kind === "turn") !== (row.role === "operator" && row.delivery !== "settled") || row.kind !== "turn" && row.delivery !== "settled"
    || (row.code !== null) !== (row.delivery === "refused") || row.subjectRef !== null && row.kind !== "turn"
    || (row.actionId !== null) !== (row.kind === "proposal" || row.kind === "decision")) context.addIssue({ code: "custom", message: "assistant-message-kind-mismatch" });
}).superRefine((row, context) => {
  const recording = row.payload.recording;
  if (recording.kind === "accepted-turn") {
    const turn = recording.acceptedTurn;
    if (row.kind !== "turn" || row.role !== "operator" || row.id !== turn.messageId || row.conversationId !== turn.conversationId
      || row.ordinal !== turn.ordinal || row.createdAt !== turn.acceptedAt
      || row.delivery === "sending" && recording.usage.state !== "pending"
      || (row.delivery === "answered" || row.delivery === "refused") && recording.usage.state === "pending") context.addIssue({ code: "custom", message: "assistant-accepted-turn-mismatch" });
  }
}).superRefine((row, context) => {
  const recording = row.payload.recording;
  if (recording.kind === "reply" && (row.role !== "assistant" || row.kind === "turn" || row.kind === "inert")) {
    context.addIssue({ code: "custom", message: "assistant-reply-kind-mismatch" });
  } else if (recording.kind === "run-watch" && (row.role !== "assistant" || row.kind !== "inert")) {
    context.addIssue({ code: "custom", message: "assistant-run-watch-message-kind-mismatch" });
  }
});
export type AssistantM1MessageRecord = z.infer<typeof AssistantM1MessageRecordSchema>;
export const AssistantM1ConversationViewSchema = AssistantConversationViewSchema.extend({
  messages: z.array(AssistantStoredMessageSchema.omit({ text: true }).extend({ at: IsoInstantSchema, payload: AssistantM1MessagePayloadSchema })).max(ASSISTANT_MESSAGES_MAX),
});

const ChainPlain = z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema });
const ChainTextRuns = z.array(ChainPlain).length(1);
export const AssistantChainProgressSchema = z.strictObject({
  id: z.uuid(), state: z.enum(["running", "stopped"]),
  parts: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("plan"), steps: z.array(z.strictObject({ runs: ChainTextRuns, state: AssistantPlanStepStateSchema })).min(1).max(5) }),
    z.strictObject({ kind: z.literal("text"), runs: ChainTextRuns }),
    AssistantSessionPartSchema,
  ])).min(1).max(3 + ASSISTANT_START_ROWS_MAX),
});
const PartIndex = z.number().int().nonnegative();
const AssistantProposalPlanSchema = z.strictObject({
  steps: z.array(AssistantProposalStepSchema.extend({ at: PartIndex })).min(1).max(5), ask: z.string().min(1).max(200).optional(),
});
export type AssistantProposalPlan = z.infer<typeof AssistantProposalPlanSchema>;
const ProposalMarkPlace = { messageId: z.uuid(), from: PartIndex, plan: AssistantProposalPlanSchema.optional() };
export const AssistantProposalMarkSchema = z.discriminatedUnion("state", [
  z.strictObject({ ...ProposalMarkPlace, state: z.enum(["open", "superseded"]) }),
  z.strictObject({ ...ProposalMarkPlace, state: z.literal("answered"), answer: z.strictObject({ messageId: z.uuid(), at: z.iso.datetime() }) }),
]);
export type AssistantProposalMark = z.infer<typeof AssistantProposalMarkSchema>;
export const AssistantM1ConversationWireSchema = AssistantM1ConversationViewSchema.extend({
  sessions: z.array(AssistantSessionViewSchema).max(ASSISTANT_MESSAGES_MAX),
  chain: AssistantChainProgressSchema.optional(),
  proposals: z.array(AssistantProposalMarkSchema).max(ASSISTANT_MESSAGES_MAX).optional(),
  turnQueue: AssistantTurnQueueSchema.optional(),
});
export type AssistantM1ConversationWire = z.infer<typeof AssistantM1ConversationWireSchema>;
export type AssistantM1ConversationView = z.infer<typeof AssistantM1ConversationViewSchema>;
export const AssistantM1SettlementSchema = z.strictObject({ delivery: AssistantDeliverySchema.extract(["answered", "refused", "delivery-unknown"]),
  code: FailureCode.optional(), usage: AssistantTurnUsageSchema,
  reply: z.strictObject({ id: z.uuid(), kind: AssistantMessageKindSchema.extract(["answer", "proposal"]), parts: AssistantReplyPartsSchema, modelText: z.string().max(16_000), actionId: z.uuid().optional(),
    navigation: AssistantDataTargetSchema.optional() }).optional(),
}).refine(value => (value.delivery === "refused") === (value.code !== undefined)
  && (value.reply === undefined || (value.reply.kind === "proposal") === (value.reply.actionId !== undefined)), "assistant-settlement-mismatch");
export type AssistantM1Settlement = z.infer<typeof AssistantM1SettlementSchema>;

const AssistantM1UsageSnapshotSchema = z.union([z.strictObject({ state: z.literal("pending") }), AssistantTurnUsageSchema]);
const AssistantM1DiagnosticSchema = z.union([
  z.strictObject({ code: z.literal("ASSISTANT_USAGE_LOG_UNAVAILABLE") }),
  z.strictObject({ code: z.literal("CHATGPT_RESOURCE_CLOSURE_UNPROVED") }),
]);
export const ASSISTANT_M1_READ_RETRY_FAILURES = Object.freeze(["ASSISTANT_READ_UNAVAILABLE", "ASSISTANT_CONTEXT_UNAVAILABLE", "ASSISTANT_RESPONSE_FAILED",
  "ASSISTANT_RESPONSE_INCOMPLETE", "ASSISTANT_RESPONSE_REFUSED", "ASSISTANT_USAGE_LIMIT", "CHATGPT_RATE_LIMITED", "ASSISTANT_CANCELLED"] as const);
const AssistantM1NoReplySchema = z.strictObject({ state: z.literal("no-reply"), reason: FailureCode, canRetry: z.boolean(),
  turn: z.strictObject({ acceptedTurn: AssistantAcceptedTurnSchema, usage: AssistantTurnUsageSchema }).nullable(),
}).refine(value => !value.canRetry || value.turn !== null && value.turn.acceptedTurn.proposalAnswer === null
  && ASSISTANT_M1_READ_RETRY_FAILURES.some(reason => reason === value.reason), "retry requires a recorded effect-free read refusal");
export const AssistantM1RespondEnvelopeSchema = z.union([
  z.strictObject({ kind: z.literal("result"), result: z.union([
    z.strictObject({ state: z.literal("answered"), reply: AssistantReplySchema }), AssistantM1NoReplySchema,
  ]), receipt: AssistantReceiptSchema.optional(), diagnostic: AssistantM1DiagnosticSchema.optional() }),
  z.strictObject({ kind: z.literal("delivery"), receipt: AssistantReceiptSchema, acceptedTurn: AssistantAcceptedTurnSchema,
    usage: AssistantM1UsageSnapshotSchema, history: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("observed") }), z.strictObject({ state: z.literal("unavailable"), code: FailureCode }),
    ]), diagnostic: AssistantM1DiagnosticSchema.optional() }),
]).superRefine((envelope, context) => {
  const accepted = envelope.kind === "delivery" ? envelope.acceptedTurn : envelope.result.state === "answered" ? envelope.result.reply.acceptedTurn : envelope.result.turn?.acceptedTurn;
  const receipt = envelope.receipt;
  if (accepted === undefined ? receipt !== undefined : receipt === undefined || receipt.conversationId !== accepted.conversationId
    || receipt.messageId !== accepted.messageId || receipt.ordinal !== accepted.ordinal || receipt.revision < accepted.acceptedRevision) {
    context.addIssue({ code: "custom", message: "assistant-receipt-identity-mismatch" });
  }
}).superRefine((envelope, context) => {
  const receipt = envelope.receipt;
  if (envelope.kind === "result") {
    if (envelope.result.state === "answered" && receipt?.delivery !== "answered"
      || envelope.result.state === "no-reply" && envelope.result.turn !== null && receipt?.delivery !== "refused"
      || envelope.diagnostic !== undefined && envelope.result.state === "no-reply" && envelope.result.canRetry) context.addIssue({ code: "custom", message: "assistant-result-delivery-mismatch" });
  }
}).superRefine((envelope, context) => {
  if (envelope.kind === "result") return;
  if (envelope.history.state === "unavailable" && envelope.receipt.delivery !== "delivery-unknown"
    || envelope.history.state === "observed" && (envelope.receipt.delivery === "sending" && envelope.usage.state !== "pending"
      || (envelope.receipt.delivery === "answered" || envelope.receipt.delivery === "refused") && envelope.usage.state === "pending")) {
    context.addIssue({ code: "custom", message: "assistant-usage-delivery-mismatch" });
  }
});
export type AssistantM1RespondEnvelope = z.infer<typeof AssistantM1RespondEnvelopeSchema>;
