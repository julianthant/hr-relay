import { AssistantModelCatalogSchema, type AssistantModelCatalog, AssistantModelPreferenceViewSchema, type AssistantModelPreferenceView, AssistantM1RequestSchema, AssistantM1RespondEnvelopeSchema, type AssistantM1RespondEnvelope, AssistantHistoryWireSchema, type AssistantHistoryWire,
  AssistantM1ConversationWireSchema, type AssistantM1ConversationWire, AssistantHistoryOperationSchema, type AssistantHistoryOperation, AssistantHistoryResultSchema, type AssistantHistoryResult, type AssistantM1Request,
  AssistantStageResultSchema, type AssistantStageResult, AssistantActivityWireSchema, type AssistantActivityWire,
  AssistantTurnOperationSchema, AssistantTurnOperationResultSchema, type AssistantTurnOperation, type AssistantTurnOperationResult } from "../../../models/dashboard/assistant.js";
import type { DashboardTransport } from "../transport.js";
import { parseOrThrow } from "./query-parse.js";

type AttachmentFile = Readonly<{ name: string; mediaType: string; bytes: Uint8Array }>;

export interface AssistantQueries {
  assistantModels?(signal?: AbortSignal): Promise<AssistantModelCatalog>;
  assistantModelPreference?(signal?: AbortSignal): Promise<AssistantModelPreferenceView>;
  assistantRespond(input: AssistantM1Request, signal?: AbortSignal): Promise<AssistantM1RespondEnvelope>;
  assistantChangeTurn?(input: AssistantTurnOperation, signal?: AbortSignal): Promise<AssistantTurnOperationResult>;
  assistantHistory?(signal?: AbortSignal): Promise<AssistantHistoryWire>;
  assistantActivity?(signal?: AbortSignal): Promise<AssistantActivityWire>;
  assistantConversation?(conversationId: string, signal?: AbortSignal): Promise<AssistantM1ConversationWire>;
  assistantHistoryWrite?(input: AssistantHistoryOperation, signal?: AbortSignal): Promise<AssistantHistoryResult>;
  assistantStageAttachment?(conversationId: string, file: AttachmentFile, signal?: AbortSignal): Promise<AssistantStageResult>;
}

const signalled = (signal: AbortSignal | undefined): RequestInit => signal === undefined ? {} : { signal };

async function respond(transport: DashboardTransport, input: AssistantM1Request, signal?: AbortSignal): Promise<AssistantM1RespondEnvelope> {
  const path = "/api/v1/assistant/respond";
  const envelope = parseOrThrow(AssistantM1RespondEnvelopeSchema, `POST ${path}`, await transport.requestJson(path, {
    method: "POST", body: JSON.stringify(AssistantM1RequestSchema.parse(input)), ...signalled(signal),
  }));
  const receipt = envelope.receipt;
  if (receipt !== undefined && (receipt.conversationId !== input.conversationId || receipt.messageId !== input.messageId)) throw new Error("assistant-receipt-mismatch");
  return envelope;
}

async function changeTurn(transport: DashboardTransport, input: AssistantTurnOperation, signal?: AbortSignal): Promise<AssistantTurnOperationResult> {
  const path = "/api/v1/assistant/turns";
  return parseOrThrow(AssistantTurnOperationResultSchema, `POST ${path}`, await transport.requestJson(path, {
    method: "POST", body: JSON.stringify(AssistantTurnOperationSchema.parse(input)), ...signalled(signal),
  }));
}

async function readConversation(transport: DashboardTransport, conversationId: string, signal?: AbortSignal): Promise<AssistantM1ConversationWire> {
  const view = parseOrThrow(AssistantM1ConversationWireSchema, "assistant-conversation",
    await transport.requestJson(`/api/v1/assistant/conversations/${encodeURIComponent(conversationId)}`, signalled(signal)));
  if (view.id !== conversationId) throw new Error("assistant-conversation-mismatch");
  return view;
}

async function stageAttachment(transport: DashboardTransport, conversationId: string, file: AttachmentFile, signal?: AbortSignal): Promise<AssistantStageResult> {
  const path = `/api/v1/assistant/conversations/${encodeURIComponent(conversationId)}/attachments`;
  const response = await transport.requestJsonResponse(path, {
    method: "POST", headers: { "content-type": file.mediaType, "x-relay-file-name": encodeURIComponent(file.name) }, body: new Uint8Array(file.bytes).buffer,
    ...signalled(signal),
  });
  const result = parseOrThrow(AssistantStageResultSchema, `POST ${path}`, response.body);
  if (result.state === "staged" && (result.attachment.name !== file.name || result.attachment.byteLength !== file.bytes.byteLength)) throw new Error("assistant-attachment-mismatch");
  return result;
}

async function writeHistory(transport: DashboardTransport, input: AssistantHistoryOperation, signal?: AbortSignal): Promise<AssistantHistoryResult> {
  const path = "/api/v1/assistant/history";
  return parseOrThrow(AssistantHistoryResultSchema, `POST ${path}`, await transport.requestJson(path, {
    method: "POST", body: JSON.stringify(AssistantHistoryOperationSchema.parse(input)), ...signalled(signal),
  }));
}

export function createAssistantQueries(transport: DashboardTransport): AssistantQueries {
  return Object.freeze({
    async assistantModels(signal?: AbortSignal) {
      return parseOrThrow(AssistantModelCatalogSchema, "assistant-models", await transport.requestJson("/api/v1/assistant/models", signalled(signal)));
    },
    async assistantModelPreference(signal?: AbortSignal) {
      return parseOrThrow(AssistantModelPreferenceViewSchema, "model-preference", await transport.requestJson("/api/v1/assistant/model-preference", signalled(signal)));
    },
    assistantRespond: (input: AssistantM1Request, signal?: AbortSignal) => respond(transport, input, signal),
    async assistantHistory(signal?: AbortSignal) {
      return parseOrThrow(AssistantHistoryWireSchema, "assistant-history", await transport.requestJson("/api/v1/assistant/history", signalled(signal)));
    },
    assistantChangeTurn: (input: AssistantTurnOperation, signal?: AbortSignal) => changeTurn(transport, input, signal),
    async assistantActivity(signal?: AbortSignal) {
      return parseOrThrow(AssistantActivityWireSchema, "assistant-activity", await transport.requestJson("/api/v1/assistant/activity", signalled(signal)));
    },
    assistantConversation: (conversationId: string, signal?: AbortSignal) => readConversation(transport, conversationId, signal),
    assistantStageAttachment: (conversationId: string, file: AttachmentFile, signal?: AbortSignal) => stageAttachment(transport, conversationId, file, signal),
    assistantHistoryWrite: (input: AssistantHistoryOperation, signal?: AbortSignal) => writeHistory(transport, input, signal),
  });
}
