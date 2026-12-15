import { AssistantTurnUsageSchema } from "../dashboard/assistant-usage.js";
import { z } from "zod";
import { PositiveIntSchema } from "../../rules/identity/ids.js";

const ChatGptContentTypeSchema = z.enum(["text/event-stream", "application/json", "text/plain", "text/html", "missing", "other"]);
export const ChatGptStreamEventTypeSchema = z.enum(["unknown", "error", "response.created", "response.in_progress", "response.queued",
  "response.completed", "response.failed", "response.incomplete", "response.output_item.added", "response.output_item.done",
  "response.content_part.added", "response.content_part.done", "response.output_text.delta", "response.output_text.done",
  "response.refusal.delta", "response.refusal.done", "response.function_call_arguments.delta", "response.function_call_arguments.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done", "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.reasoning_text.delta", "response.reasoning_text.done", "response.custom_tool_call_input.delta", "response.custom_tool_call_input.done",
  "response.output_text.annotation.added", "response.file_search_call.in_progress", "response.file_search_call.searching", "response.file_search_call.completed",
  "response.web_search_call.in_progress", "response.web_search_call.searching", "response.web_search_call.completed", "response.image_generation_call.completed",
  "response.image_generation_call.generating", "response.image_generation_call.in_progress", "response.image_generation_call.partial_image",
  "response.mcp_call_arguments.delta", "response.mcp_call_arguments.done", "response.mcp_call.completed", "response.mcp_call.failed", "response.mcp_call.in_progress",
  "response.mcp_list_tools.completed", "response.mcp_list_tools.failed", "response.mcp_list_tools.in_progress", "response.code_interpreter_call.in_progress",
  "response.code_interpreter_call.interpreting", "response.code_interpreter_call.completed", "response.code_interpreter_call_code.delta", "response.code_interpreter_call_code.done",
  "response.audio.delta", "response.audio.done", "response.audio.transcript.delta", "response.audio.transcript.done", "response.compaction.compacting",
  "response.shell_call_command.added", "response.shell_call_command.delta", "response.shell_call_command.done", "response.shell_call_output_content.delta", "response.shell_call_output_content.done"]);
export const ChatGptShapeKeySchema = z.enum(["*", "[]", "type", "sequence_number", "response", "id", "object", "status", "model", "output",
  "error", "code", "message", "incomplete_details", "reason", "created_at", "completed_at", "content", "role", "text", "annotations", "logprobs",
  "summary", "encrypted_content", "call_id", "name", "namespace", "arguments", "caller", "usage", "input_tokens", "output_tokens", "total_tokens",
  "input_tokens_details", "output_tokens_details", "reasoning_tokens", "cached_tokens", "cache_write_tokens", "instructions", "metadata", "tools",
  "tool_choice", "parallel_tool_calls", "previous_response_id", "store", "temperature", "top_p", "truncation", "reasoning", "effort", "format",
  "verbosity", "max_output_tokens", "max_tool_calls", "user", "service_tier", "background", "conversation", "access_programs", "cyber"]);
const ChatGptShapePathSchema = z.array(ChatGptShapeKeySchema).max(8);
export const ChatGptInferenceDiagnosticSchema = z.strictObject({
  operation: z.enum(["ocr", "assistant", "account"]),
  path: z.enum(["transport", "http-error-body", "http-error", "content-type", "stream-read", "stream-decode", "stream-json", "stream-schema",
    "stream-error", "stream-refusal", "response-failed", "response-incomplete", "stream-delta", "stream-done", "terminal-schema", "output-schema", "stream-incomplete", "usage-persistence", "resource-closure",
    "auth-account", "auth-refresh", "auth-refresh-rotation", "auth-refresh-subject", "auth-token-http", "auth-token-body", "auth-token-schema", "auth-discovery", "auth-jwks", "auth-id-token-header", "auth-id-token-signature", "auth-id-token-claims", "auth-id-token-audience", "auth-id-token-time", "auth-id-token-nonce",
    "catalog-request", "catalog-body", "catalog-schema"]),
  jsonFailure: z.enum(["missing-body", "read", "too-large", "decode", "parse"]).optional(),
  contentType: ChatGptContentTypeSchema,
  hasBody: z.boolean().optional(),
  transport: z.strictObject({ source: z.enum(["native", "injected"]), status: z.number().int().min(100).max(599),
    contentType: ChatGptContentTypeSchema, hasBody: z.boolean(), redirected: z.boolean(), target: z.enum(["expected", "other", "missing"]) }).optional(),
  events: z.strictObject({ types: z.array(ChatGptStreamEventTypeSchema).max(256), truncated: z.boolean() }).optional(),
  terminalShape: z.strictObject({ fields: z.array(z.strictObject({ path: ChatGptShapePathSchema,
    type: z.enum(["object", "array", "null", "string", "number", "boolean"]) })).max(128), truncated: z.boolean() }).optional(),
  terminalIssues: z.strictObject({ issues: z.array(z.strictObject({ path: ChatGptShapePathSchema,
    code: z.enum(["invalid_type", "too_big", "too_small", "invalid_format", "invalid_value", "custom", "invalid_union", "invalid_key", "invalid_element", "not_multiple_of", "unrecognized_keys"]) })).max(16),
    truncated: z.boolean() }).optional(),
  providerCode: z.enum(["none", "unknown", "subscription_sharing_user_not_eligible", "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_usage_unavailable", "subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported",
    "subscription_sharing_invalid_user", "subscription_sharing_user_unavailable", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
    "model_not_found", "invalid_request_error", "unsupported_value", "unsupported_parameter", "missing_required_parameter", "invalid_value", "invalid_type",
    "rate_limit_exceeded", "insufficient_quota", "server_error", "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated", "invalid_client"]),
});
export type ChatGptInferenceDiagnostic = z.infer<typeof ChatGptInferenceDiagnosticSchema>;

export const DebugEventSchema = z.strictObject({
  category: z.enum(["session", "duo", "worker", "http", "sse", "client", "boot"]),
  phase: z.enum(["started", "settled", "failed", "reset", "acquired", "renewed", "released", "expired"]),
  correlationId: z.string().min(1).max(128),
  code: z.string().max(128).optional(),
  area: z.string().min(1).max(128).regex(/^[a-z0-9-]+$/u).optional(),
  reason: z.string().min(1).max(128).regex(/^[a-z0-9-]+$/u).optional(),
  message: z.string().max(65536).optional(),
  stack: z.string().max(65536).optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).optional(),
  route: z.string().max(512).optional(),
  status: z.number().int().min(100).max(599).optional(),
  chatGptInference: ChatGptInferenceDiagnosticSchema.optional(),
  assistantUsage: AssistantTurnUsageSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  cursor: z.string().max(256).optional(),
  pending: z.number().int().nonnegative().optional(),
  omitted: z.number().int().nonnegative().optional(),
  release: z.string().min(1).max(128).optional(),
  surface: z.string().min(1).max(128).optional(),
  build: z.string().min(1).max(128),
  pid: PositiveIntSchema,
  pinned: z.boolean().default(false),
});
export type DebugEvent = z.infer<typeof DebugEventSchema>;

export function debugEventLevel(event: Pick<DebugEvent, "phase" | "reason" | "status"> & Partial<Pick<DebugEvent, "code">>): "error" | "warn" | "info" {

  if (event.code === "CHATGPT_OCR_CANCELLED" || event.reason === "request-disconnected") return "info";
  if (event.reason === "outcome-unknown" || event.status !== undefined && event.status >= 500) return "error";
  if (event.reason === "operation-refused" || event.reason === "remote-revocation-unconfirmed"
    || event.phase === "expired" || event.phase === "reset" || event.status !== undefined && event.status >= 400) return "warn";
  return event.phase === "failed" ? "error" : "info";
}
