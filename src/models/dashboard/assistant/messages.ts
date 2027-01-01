import { z } from "zod";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { AssistantModelSlugSchema } from "../../config/assistant-model-preference.js";
import { AssistantCallUsageSchema } from "../assistant-usage.js";
import { ASSISTANT_ATTACHMENTS_PER_SEND, AssistantUserContentPartSchema } from "./attachments.js";

const FunctionNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u);

const AssistantFunctionCallSchema = z.strictObject({ type: z.literal("function_call"), id: z.string().min(1).max(256).optional(),
  call_id: z.string().min(1).max(256), namespace: FunctionNameSchema, name: FunctionNameSchema,
  arguments: z.string().max(32_000), status: z.literal("completed").optional(), async: z.literal(false).optional(),
  caller: z.strictObject({ type: z.literal("direct") }).nullish(),
});
const AssistantMessageSchema = z.object({ type: z.literal("message"), id: z.string().min(1).max(256).optional(), role: z.literal("assistant"),
  status: z.literal("completed"), content: z.array(z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) }).passthrough()).min(1).max(8),
}).passthrough();
export const AssistantResponseItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reasoning"), id: z.string().min(1).max(256), status: z.literal("completed").optional(),
    summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) }).passthrough()).max(32),
  }).passthrough(), AssistantMessageSchema, AssistantFunctionCallSchema,
]);
const AssistantFunctionOutputSchema = z.strictObject({ type: z.literal("function_call_output"), call_id: z.string().min(1).max(256), namespace: FunctionNameSchema, name: FunctionNameSchema,
  caller: z.strictObject({ type: z.literal("direct") }).nullish(), output: z.string().max(32_000) });

export const AssistantInputItemSchema = z.union([
  z.strictObject({ role: z.enum(["user", "developer"]), content: z.string().min(1).max(80_000) }),
  z.strictObject({ role: z.literal("user"), content: z.array(AssistantUserContentPartSchema).min(2).max(1 + ASSISTANT_ATTACHMENTS_PER_SEND * 2) }),
  AssistantResponseItemSchema, AssistantFunctionOutputSchema,
]);
export type AssistantInputItem = z.infer<typeof AssistantInputItemSchema>;

export const AssistantInferenceResultSchema = z.strictObject({ responseId: z.string().min(1).max(256), model: AssistantModelSlugSchema,
  output: z.array(AssistantResponseItemSchema).min(1).max(32), usage: AssistantCallUsageSchema,
});
export type AssistantInferenceResult = z.infer<typeof AssistantInferenceResultSchema>;

function hasStrictProperties(node: object): boolean {
  if (!("properties" in node) || typeof node.properties !== "object" || node.properties === null || Array.isArray(node.properties)
    || !("additionalProperties" in node) || node.additionalProperties !== false || !("required" in node) || !Array.isArray(node.required)
    || node.required.length !== Object.keys(node.properties).length) return false;
  const required = node.required;
  return Object.keys(node.properties).every(key => required.includes(key));
}

function strictParameters(node: unknown): boolean {
  if (Array.isArray(node)) return node.every(strictParameters);
  if (typeof node !== "object" || node === null) return true;
  if (("type" in node && node.type === "object" || "properties" in node) && !hasStrictProperties(node)) return false;
  return Object.values(node).every(strictParameters);
}

const AssistantFunctionDefinitionSchema = z.strictObject({ type: z.literal("function"), name: FunctionNameSchema,
  description: z.string().min(1).max(4000), strict: z.literal(true), parameters: z.record(z.string(), JsonValueSchema).refine(value => {
    return value.type === "object" && strictParameters(value);
  }),
});
export const ASSISTANT_MAX_TOOLS = 23;
export const AssistantFunctionNamespaceSchema = z.strictObject({ type: z.literal("namespace"), name: FunctionNameSchema,
  description: z.string().min(1).max(4000), tools: z.array(AssistantFunctionDefinitionSchema).min(1).max(ASSISTANT_MAX_TOOLS),
});
export type AssistantFunctionNamespace = z.infer<typeof AssistantFunctionNamespaceSchema>;
export const ASSISTANT_INPUT_ITEMS_MAX = 128;
export const AssistantInferenceRequestSchema = z.strictObject({ model: AssistantModelSlugSchema,
  reasoning: z.strictObject({ effort: z.enum(["low", "medium", "high", "xhigh", "max"]) }),
  input: z.array(AssistantInputItemSchema).min(1).max(ASSISTANT_INPUT_ITEMS_MAX), tools: z.array(AssistantFunctionNamespaceSchema).max(8),
}).superRefine((value, context) => {
  const namespaces = new Set<string>();
  for (const namespace of value.tools) {
    if (namespaces.has(namespace.name) || new Set(namespace.tools.map(tool => tool.name)).size !== namespace.tools.length) context.addIssue({ code: "custom", message: "Duplicate assistant function identity" });
    namespaces.add(namespace.name);
  }
}).superRefine((value, context) => {
  const calls = new Map<string, { namespace: string; name: string; settled: boolean }>();
  for (const item of value.input) {
    if (!("type" in item)) continue;
    if (item.type === "function_call") {
      const namespace = value.tools.find(namespace => namespace.name === item.namespace);
      if (namespace?.tools.filter(tool => tool.name === item.name).length !== 1) context.addIssue({ code: "custom", message: "Unknown assistant function identity" });
      if (calls.has(item.call_id)) context.addIssue({ code: "custom", message: "Duplicate assistant call identity" });
      calls.set(item.call_id, { namespace: item.namespace, name: item.name, settled: false });
    } else if (item.type === "function_call_output") {
      const call = calls.get(item.call_id);
      if (call === undefined || call.settled || call.namespace !== item.namespace || call.name !== item.name) context.addIssue({ code: "custom", message: "Unbound assistant function output" });
      else call.settled = true;
    }
  }
  if ([...calls.values()].some(call => !call.settled)) context.addIssue({ code: "custom", message: "Missing assistant function output" });
});
export type AssistantInferenceRequest = z.infer<typeof AssistantInferenceRequestSchema>;

export {
  ASSISTANT_CHATS_MAX, ASSISTANT_MESSAGES_MAX, ASSISTANT_CHAT_TTL_MS, ASSISTANT_HISTORY_BODY_MAX_BYTES,
  ASSISTANT_HISTORY_METADATA_MAX_UNITS, AssistantConversationRecordSchema,
  type AssistantConversationRecord, AssistantMessageRecordSchema, type AssistantMessageRecord,
  type AssistantHistoryView, AssistantHistoryOperationSchema, type AssistantHistoryOperation,
  AssistantHistoryResultSchema, type AssistantHistoryResult, type AssistantReceipt,
  AssistantHistoryWireSchema, type AssistantHistoryWire,
} from "./conversation-history.js";

export {
  AssistantDataPageSchema, AssistantQueueFilterSchema, AssistantDataTargetSchema,
  type AssistantDataTarget, AssistantRunWatchStateSchema, AssistantRunWatchEventSchema,
  type AssistantRunWatchEvent, assistantRunWatchPart, AssistantActivityWireSchema,
  type AssistantActivityWire, AssistantValueSourceSchema, type AssistantValueSource,
  AssistantInlineSchema, type AssistantInline, AssistantSessionPartSchema, type AssistantPlanStepState,
  AssistantReplyPartSchema, type AssistantReplyPart, assistantReplyDisplayUnits,
  AssistantReplyPartsSchema, AssistantReplySchema, AssistantSessionViewSchema,
  type AssistantSessionView,
} from "./reply-parts.js";

export {
  AssistantM1MessagePayloadSchema, type AssistantM1MessagePayload, AssistantM1MessageRecordSchema,
  type AssistantM1MessageRecord, AssistantM1ConversationViewSchema, AssistantChainProgressSchema,
  AssistantM1ConversationWireSchema, type AssistantM1ConversationWire, type AssistantM1ConversationView,
  AssistantM1SettlementSchema, type AssistantM1Settlement, ASSISTANT_M1_READ_RETRY_FAILURES,
  AssistantM1RespondEnvelopeSchema, type AssistantM1RespondEnvelope,
  AssistantProposalMarkSchema, type AssistantProposalMark, type AssistantProposalPlan,
} from "./message-delivery.js";
