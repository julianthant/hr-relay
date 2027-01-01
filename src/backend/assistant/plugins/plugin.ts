import { z } from "zod";
import type {
  AssistantScreen, AssistantAcceptedTurn, AssistantFailureCode, AssistantInline, AssistantReplyPart, AssistantProposalFact, AssistantProposalOptions, AssistantProposalRow, AssistantToolTier,
} from "../../../models/dashboard/assistant.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { AssistantReferenceKind, AssistantReferenceTable } from "../references.js";

export type AssistantToolLeafOrigin = "repository-authored" | "declared-redacted" | "captured-hr-value";
export interface AssistantToolContext {
  readonly signal: AbortSignal;
  readonly screen?: AssistantScreen;
  readonly references: AssistantReferenceTable;
  readonly actorId: string;
  readonly conversationId: string;
  readonly operatorText: string;
  readonly pdfChoiceSource?: string;
  readonly selectWorkflow?: (value: string) => string;
  readonly editReads?: Map<string, string>;
  assertCurrent(): void;
  assertRetainedCurrent(): void;
}
interface AssistantToolIdentity {
  readonly name: string;
  readonly tier: AssistantToolTier;
  readonly description: string;
  readonly parameters: z.ZodType;
}
export interface AssistantReadTool extends AssistantToolIdentity {
  readonly kind: "read";
  readonly output: z.ZodType;
  readonly privacy: readonly Readonly<{ path: string; origin: AssistantToolLeafOrigin }>[];
  invoke(argumentsValue: unknown, context: AssistantToolContext): Promise<JsonValue>;
}
export interface AssistantSessionTool extends Omit<AssistantReadTool, "kind" | "invoke"> {
  readonly kind: "session";
  request(argumentsValue: unknown, context: AssistantToolContext): Readonly<{ workflowId: string; entries: readonly string[] }>;
}
export type AssistantProposalDraft = Readonly<{
  label: string;
  dryRun: boolean;
  options: AssistantProposalOptions | null;
  rows: readonly Omit<AssistantProposalRow, "id" | "ordinal">[];
  effect: AssistantProposalFact | null;
  pdfReview?: Readonly<{ filesToOnbase: boolean; roster: readonly string[] }>;
  skipped?: readonly (readonly AssistantInline[])[];
  preview?: readonly (readonly AssistantInline[])[];
  reply?: readonly AssistantReplyPart[];
  failure?: AssistantReplyPart;
  include?(signal: AbortSignal, assertCurrent: () => void): Promise<AssistantProposalDraft>;
}>;
export interface AssistantProposalTool extends Omit<AssistantReadTool, "kind" | "invoke"> {
  readonly kind: "proposal";
  prepare(argumentsValue: unknown, context: AssistantToolContext): Promise<AssistantProposalDraft>;
}
export interface AssistantChangeContext extends AssistantToolContext {
  readonly acceptedTurn: AssistantAcceptedTurn;
  readonly selectedRunId?: string;
  readonly editReads: Map<string, string>;
}
export interface AssistantChangeTool extends Omit<AssistantReadTool, "kind" | "invoke"> {
  readonly kind: "change";
  change(argumentsValue: unknown, context: AssistantChangeContext): Promise<() => AssistantReplyPart>;
}
export const AssistantChangeOutput = z.strictObject({ status: z.literal("applied") });
export type AssistantTool = AssistantReadTool | AssistantSessionTool | AssistantProposalTool | AssistantChangeTool;
export interface AssistantPlugin {
  readonly domain: string;
  readonly tools: readonly AssistantTool[];
}
export class AssistantToolRefusal extends Error {
  constructor(readonly code: AssistantFailureCode) { super(code); this.name = "AssistantToolRefusal"; }
}

export const referenceSchema = (kind: AssistantReferenceKind) => z.string().regex(new RegExp(`^\\[\\[${kind}[1-9][0-9]{0,3}\\.g[1-9][0-9]{0,8}\\]\\]$`, "u"));
