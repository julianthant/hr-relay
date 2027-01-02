import { z } from "zod";
import {
  AssistantActivityWireSchema, AssistantHistoryOperationSchema, AssistantHistoryWireSchema,
  AssistantM1ConversationWireSchema, AssistantM1RequestSchema, AssistantM1RespondEnvelopeSchema,
  AssistantTurnOperationSchema,
} from "../../../../../src/models/dashboard/assistant.js";
import { assistantToolEgress } from "../assistant-tool-egress.js";
import type { LeafOrigin, RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

const ASSISTANT_INLINE_LEAF_ORIGINS: readonly (readonly [string, LeafOrigin])[] = [
  ["text", "external-text"], ["label", "external-text"], ["value", "captured-hr-value"], ["previous", "captured-hr-value"],
  ["target.query.q", "external-text"], ["target.query.facets.subject", "captured-hr-value"], ["target.libraryId", "repository-authored"],
  ...["source.fieldId", "source.fieldPath[]", "source.libraryId"].map(path => [path, "repository-authored"] as const),
  ...["source.rowId", "source.sheetId"].map(path => [path, "captured-hr-value"] as const),
];
export const ASSISTANT_PART_LEAF_ORIGINS: readonly (readonly [string, LeafOrigin])[] = [
  ["label", "captured-hr-value"], ["meta", "repository-authored"],
  ...["runs[]", "items[][]", "steps[].runs[]"].flatMap(prefix => ASSISTANT_INLINE_LEAF_ORIGINS.map(([path, origin]) => [`${prefix}.${path}`, origin] as const)),
];

export const assistantCatalog: {
  readonly surfaces: readonly RedactionSurface[];
  readonly origins: readonly SurfaceLeafOrigin[];
} = {
  surfaces: [
    { id: "request/assistant", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantM1RequestSchema },
    { id: "request/assistant-turn", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantTurnOperationSchema },
    { id: "wire/assistant", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantM1RespondEnvelopeSchema },
    { id: "request/assistant-history", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantHistoryOperationSchema },
    { id: "wire/assistant-history", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantHistoryWireSchema },
    { id: "wire/assistant-activity", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantActivityWireSchema },
    { id: "wire/assistant-conversation", egress: "operator-loopback", module: "src/models/dashboard/assistant.ts", schema: AssistantM1ConversationWireSchema },
    { id: "egress/assistant-user-message", egress: "process-egress", module: "src/backend/assistant/service.ts", schema: z.strictObject({ content: z.string() }) },
    { id: "egress/assistant-replay", egress: "process-egress", module: "src/backend/assistant/service.ts", schema: z.strictObject({ answer: z.string(), caption: z.string() }) },
    ...assistantToolEgress().surfaces,
  ],
  origins: [
    { surface: "request/assistant", path: "message", origin: "operator-authored" },
    { surface: "request/assistant-turn", path: "request.message", origin: "operator-authored" },
    { surface: "request/assistant-turn", path: "message", origin: "operator-authored" },
    ...["title", "draft", "composer"].flatMap(path => [{ surface: "request/assistant-history", path, origin: "operator-authored" as const },
      { surface: "wire/assistant-conversation", path, origin: "operator-authored" as const }]),
    { surface: "request/assistant-history", path: "previous.draft", origin: "operator-authored" },
    { surface: "request/assistant-history", path: "previous.composer", origin: "operator-authored" },
    { surface: "request/assistant-history", path: "text", origin: "repository-authored" },
    { surface: "request/assistant-history", path: "messages[].text", origin: "external-text" },
    { surface: "wire/assistant-history", path: "chats[].title", origin: "operator-authored" },
    { surface: "wire/assistant-history", path: "watchEvents[].title", origin: "repository-authored" },
    { surface: "wire/assistant-activity", path: "rows[].label", origin: "captured-hr-value" },
    { surface: "wire/assistant-activity", path: "rows[].target.libraryId", origin: "repository-authored" },
    { surface: "wire/assistant-activity", path: "rows[].target.query.q", origin: "external-text" },
    { surface: "wire/assistant-activity", path: "rows[].target.query.facets.subject", origin: "captured-hr-value" },
    { surface: "wire/assistant-conversation", path: "messages[].attachments[].name", origin: "local-filesystem-name" },
    { surface: "wire/assistant-conversation", path: "turnQueue.items[].attachments[].name", origin: "local-filesystem-name" },
    { surface: "wire/assistant-conversation", path: "turnQueue.items[].message", origin: "operator-authored" },
    { surface: "wire/assistant-conversation", path: "messages[].payload.recording.navigation.libraryId", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "messages[].payload.recording.navigation.query.q", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "messages[].payload.recording.navigation.query.facets.subject", origin: "captured-hr-value" },
    { surface: "egress/assistant-user-message", path: "content", origin: "operator-authored",
      exception: "Operator decision D1 (11-06): the operator's typed assistant message is sent to ChatGPT as typed, after maskOperatorText replaces Employee IDs with references and SSNs, emails, phone numbers and long digit runs with fixed markers." },
    { surface: "egress/assistant-replay", path: "answer", origin: "external-text",
      exception: "Operator decision D3 (11-06): a stored answer's model text, which carries references and never substituted values, is replayed to ChatGPT in later turns of the same chat; imported and local rows never replay." },
    { surface: "egress/assistant-replay", path: "caption", origin: "repository-authored" },
    ...assistantToolEgress().origins,
    { surface: "wire/assistant", path: "result.reply.navigation.libraryId", origin: "repository-authored" },
    { surface: "wire/assistant", path: "result.reply.navigation.query.q", origin: "repository-authored" },
    { surface: "wire/assistant", path: "result.reply.navigation.query.facets.subject", origin: "captured-hr-value" },
    ...ASSISTANT_PART_LEAF_ORIGINS.map(([path, origin]) => ({ surface: "wire/assistant", path: `result.reply.parts[].${path}`, origin })),
    ...ASSISTANT_PART_LEAF_ORIGINS.map(([path, origin]) => ({ surface: "wire/assistant-conversation", path: `messages[].payload.parts[].${path}`, origin })),
    { surface: "wire/assistant-conversation", path: "messages[].payload.parts[]", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "chain.parts[].label", origin: "captured-hr-value" },
    { surface: "wire/assistant-conversation", path: "chain.parts[].meta", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "chain.parts[].runs[].text", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "chain.parts[].steps[].runs[].text", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "proposals[].plan.ask", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "proposals[].plan.steps[].label", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "proposals[].plan.steps[].facts[].label", origin: "repository-authored" },
    { surface: "wire/assistant-conversation", path: "proposals[].plan.steps[].facts[].value", origin: "external-text" },
    { surface: "wire/assistant-conversation", path: "proposals[].plan.steps[].facts[].line", origin: "external-text" },
    { surface: "wire/assistant-conversation", path: "sessions[].label", origin: "captured-hr-value" },
    { surface: "wire/assistant-conversation", path: "sessions[].workflow", origin: "repository-authored" },
  ],
};
