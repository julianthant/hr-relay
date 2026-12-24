import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { it } from "vitest";
import { assistantProposalDigest } from "../../../src/models/dashboard/assistant.js";

it("exposes exactly the Assistant wire's supported value and type names", () => {
  const path = fileURLToPath(new URL("../../../src/models/dashboard/assistant.ts", import.meta.url));
  const program = ts.createProgram([path], { module: ts.ModuleKind.NodeNext, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  assert.ok(source);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  assert.ok(moduleSymbol);

  assert.deepEqual(checker.getExportsOfModule(moduleSymbol).map(symbol => symbol.getName()).sort(), [
    "ASSISTANT_ATTACHMENTS_PER_SEND",
    "ASSISTANT_ATTACHMENT_PROFILE_MAX_BYTES",
    "ASSISTANT_ATTACHMENT_STAGE_TTL_MS",
    "ASSISTANT_ATTACHMENT_TYPES",
    "ASSISTANT_ATTACHMENT_UPLOAD_MS",
    "ASSISTANT_CHATS_MAX",
    "ASSISTANT_CHAT_TTL_MS",
    "ASSISTANT_CONTEXT_MEDIA_MAX_BYTES",
    "ASSISTANT_CONTEXT_TEXT_MAX_BYTES",
    "ASSISTANT_DEFAULT_EFFORT",
    "ASSISTANT_DEFAULT_MODEL",
    "ASSISTANT_FAILURES",
    "ASSISTANT_HISTORY_BODY_MAX_BYTES",
    "ASSISTANT_HISTORY_METADATA_MAX_UNITS",
    "ASSISTANT_INPUT_ITEMS_MAX",
    "ASSISTANT_M1_READ_RETRY_FAILURES",
    "ASSISTANT_MAX_TOOLS",
    "ASSISTANT_MESSAGES_MAX",
    "ASSISTANT_MODEL_COMMAND",
    "ASSISTANT_REQUEST_MAX_BYTES",
    "ASSISTANT_START_ROWS_MAX",
    "ASSISTANT_TURN_QUEUE_MAX",
    "ASSISTANT_WORKSHEET_ROWS_MAX",
    "AssistantAcceptedTurn",
    "AssistantAcceptedTurnSchema",
    "AssistantActivityWire",
    "AssistantActivityWireSchema",
    "AssistantApprovalMode",
    "AssistantApprovalModeSchema",
    "AssistantAttachmentMediaType",
    "AssistantAttachmentMediaTypeSchema",
    "AssistantAttachmentNameSchema",
    "AssistantAttachmentRecord",
    "AssistantAttachmentRecordSchema",
    "AssistantChainProgressSchema",
    "AssistantConversationRecord",
    "AssistantConversationRecordSchema",
    "AssistantDataPageSchema",
    "AssistantDataTarget",
    "AssistantDataTargetSchema",
    "AssistantDeliverySchema",
    "AssistantFailureCode",
    "AssistantFunctionNamespace",
    "AssistantFunctionNamespaceSchema",
    "AssistantHistoryOperation",
    "AssistantHistoryOperationSchema",
    "AssistantHistoryResult",
    "AssistantHistoryResultSchema",
    "AssistantHistoryView",
    "AssistantHistoryWire",
    "AssistantHistoryWireSchema",
    "AssistantInferenceRequest",
    "AssistantInferenceRequestSchema",
    "AssistantInferenceResult",
    "AssistantInferenceResultSchema",
    "AssistantInline",
    "AssistantInlineSchema",
    "AssistantInputItem",
    "AssistantM1ConversationView",
    "AssistantM1ConversationViewSchema",
    "AssistantM1ConversationWire",
    "AssistantM1ConversationWireSchema",
    "AssistantM1MessagePayload",
    "AssistantM1MessagePayloadSchema",
    "AssistantM1MessageRecord",
    "AssistantM1MessageRecordSchema",
    "AssistantM1Request",
    "AssistantM1RequestSchema",
    "AssistantM1RespondEnvelope",
    "AssistantM1RespondEnvelopeSchema",
    "AssistantM1Settlement",
    "AssistantM1SettlementSchema",
    "AssistantMessageRecord",
    "AssistantMessageRecordSchema",
    "AssistantModelCatalog",
    "AssistantModelCatalogSchema",
    "AssistantModelPreferenceRecordSchema",
    "AssistantModelPreferenceView",
    "AssistantModelPreferenceViewSchema",
    "AssistantPlanStepState",
    "AssistantProposalFact",
    "AssistantProposalMark",
    "AssistantProposalMarkSchema",
    "AssistantProposalOperationSchema",
    "AssistantProposalOptions",
    "AssistantProposalPlan",
    "AssistantProposalRecord",
    "AssistantProposalRecordSchema",
    "AssistantProposalRow",
    "AssistantProposalSnapshot",
    "AssistantProposalSnapshotSchema",
    "AssistantProposalStateSchema",
    "AssistantProposalStep",
    "AssistantProposalStepSchema",
    "AssistantQueueFilterSchema",
    "AssistantReceipt",
    "AssistantReplyPart",
    "AssistantReplyPartSchema",
    "AssistantReplyPartsSchema",
    "AssistantReplySchema",
    "AssistantRowResultSchema",
    "AssistantRunWatchEvent",
    "AssistantRunWatchEventSchema",
    "AssistantRunWatchStateSchema",
    "AssistantScreen",
    "AssistantSessionClaim",
    "AssistantSessionClaimSchema",
    "AssistantSessionOutcome",
    "AssistantSessionOutcomeSchema",
    "AssistantSessionPartSchema",
    "AssistantSessionView",
    "AssistantSessionViewSchema",
    "AssistantStageResult",
    "AssistantStageResultSchema",
    "AssistantToolTier",
    "AssistantTurnOperation",
    "AssistantTurnOperationResult",
    "AssistantTurnOperationResultSchema",
    "AssistantTurnOperationSchema",
    "AssistantTurnQueue",
    "AssistantTurnQueueSchema",
    "AssistantUserContentPart",
    "AssistantValueSource",
    "AssistantValueSourceSchema",
    "AssistantWorksheetScope",
    "AssistantWorksheetScopeSchema",
    "assistantInputMedia",
    "assistantProposalDigest",
    "assistantReplyDisplayUnits",
    "assistantRunWatchPart",
    "assistantSessionAttribution",
    "assistantUserParts",
  ]);
});

const proposalMetadata = {
  profileId: "00000000-0000-4000-8000-000000000001",
  conversationId: "00000000-0000-4000-8000-000000000002",
  sourceMessageId: "00000000-0000-4000-8000-000000000003",
  renderedMessageId: "00000000-0000-4000-8000-000000000004",
  revision: 1,
  createdAt: "2026-01-01T12:00:00.000Z",
};

const startOptions = { browserMode: "headless", captureBrowserScreenshots: false, priority: "interactive" } as const;
const startRow = {
  id: "00000000-0000-4000-8000-000000000005",
  ordinal: 1,
  title: "Review café request",
  display: { kind: "request" },
  operation: {
    kind: "workflow-start",
    workflowId: "example-workflow",
    submission: { request: { priority: "normal", includeHistory: false }, flags: ["review", "confirm"] },
    reviewed: "a".repeat(64),
  },
} satisfies Parameters<typeof assistantProposalDigest>[0]["rows"][number];

it("preserves the digest of a standalone start proposal", () => {
  const digest = assistantProposalDigest({
    ...proposalMetadata,
    id: "00000000-0000-4000-8000-000000000006",
    label: "Start example workflow",
    dryRun: true,
    options: startOptions,
    rows: [startRow],
  });

  assert.equal(digest, "5f3985dfb56833cf4ce39e9662a90105ab1405828d52bba8302f2aee4602f5c4");
});

it("preserves the digest of a chained proposal with an existing rendered digest", () => {
  const pauseRowId = "00000000-0000-4000-8000-000000000007";
  const digest = assistantProposalDigest({
    ...proposalMetadata,
    id: "00000000-0000-4000-8000-000000000009",
    renderedDigest: "b".repeat(64),
    label: "Start and pause",
    dryRun: false,
    options: null,
    rows: [startRow, {
      id: pauseRowId,
      ordinal: 2,
      title: "Pause example run",
      display: { kind: "request" },
      operation: {
        kind: "run-action",
        runId: "00000000-0000-4000-8000-000000000008",
        expectedVersion: 2,
        action: "pause",
      },
    }],
    chainSteps: [
      { stepId: "00000000-0000-4000-8000-000000000010", label: "Start example workflow", dryRun: true, options: startOptions, rowIds: [startRow.id] },
      { stepId: "00000000-0000-4000-8000-000000000011", label: "Pause example run", dryRun: false, options: null, rowIds: [pauseRowId] },
    ],
  });

  assert.equal(digest, "749be390fff59b2605d70d57a4169633e1173456fa79007b62e7cd688ba63a30");
});
