import { z } from "zod";
import { IsoInstantSchema, LocalDateSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { ActionConfirmWireSchema } from "./actions.js";
import { IdentityApprovalChoiceSchema } from "../workflows/separations/identity-approval-choice.js";

export const RunDecisionTypeSchema = z.enum([
  "identity-mismatch", "pick-person", "pick-row", "review-before-write",
  "write-parked", "write-unknown", "read-back-failed", "failed-retryable", "failed-after-write",
  "member-failed", "correct-value", "workbook-row", "sign-in",
  "paused", "stalled", "refused", "cancelling",
]);
export type RunDecisionType = z.infer<typeof RunDecisionTypeSchema>;

const Text = z.string().min(1);
const Pattern = Text.superRefine((pattern, ctx) => {
  try { new RegExp(pattern, "u"); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    ctx.addIssue({ code: "custom", message: "pattern must compile" });
  }
});

export const DecisionSendSchema = z.discriminatedUnion("via", [
  z.strictObject({ via: z.literal("action"), actionKey: Text }),
  z.strictObject({ via: z.literal("row-action"), actionKey: Text }),
  z.strictObject({ via: z.literal("gate-arm"), gateNodeId: Text, expectedVersion: z.number().int().positive(), arm: Text }),
  z.strictObject({ via: z.literal("start-plan") }),
  z.strictObject({ via: z.literal("command"), family: Text, type: Text }),
]);
export type DecisionSend = z.infer<typeof DecisionSendSchema>;

export const CandidateTableWireSchema = z.strictObject({
  title: Text,
  columns: z.array(z.strictObject({ id: Text, label: Text })).min(1),
  rows: z.array(z.strictObject({
    id: Text,
    name: Text,
    sheetId: Text.optional(),
    rowId: Text.optional(),
    eid: z.string().regex(/^\d{8}$/u).optional(),
    chosenFrom: IdentityApprovalChoiceSchema.optional(),
    rowNumber: z.number().int().positive().optional(),
    cells: z.array(z.strictObject({ columnId: Text, value: z.string(), tone: z.literal("attention").optional() })).min(1),
  })).min(1),
  typed: z.strictObject({ label: Text, placeholder: Text, pattern: Pattern, lookup: z.literal(true).optional() }).optional(),
}).superRefine((table, context) => {
  const columns = new Set(table.columns.map(({ id }) => id));
  if (columns.size !== table.columns.length) context.addIssue({ code: "custom", path: ["columns"], message: "candidate columns must be unique" });
  if (new Set(table.rows.map(({ id }) => id)).size !== table.rows.length) context.addIssue({ code: "custom", path: ["rows"], message: "candidate rows must be unique" });
  for (const [index, row] of table.rows.entries()) {
    if (row.cells.some(cell => !columns.has(cell.columnId))) context.addIssue({ code: "custom", path: ["rows", index], message: "a candidate cell must name a declared column" });
  }
});
export type CandidateTableWire = z.infer<typeof CandidateTableWireSchema>;

export const DecisionInputWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), label: Text, placeholder: Text.optional(), pattern: Pattern.optional(), prefill: Text.optional() }),
  z.strictObject({ kind: z.literal("date"), label: Text }),
  z.strictObject({ kind: z.literal("candidate"), table: CandidateTableWireSchema }),
]);
export type DecisionInputWire = z.infer<typeof DecisionInputWireSchema>;

export const DecisionOptionWireSchema = z.strictObject({
  id: Text,
  label: Text,
  hint: Text.optional(),
  recommended: z.literal(true).optional(),
  send: DecisionSendSchema,
  input: DecisionInputWireSchema.optional(),
  confirm: ActionConfirmWireSchema.optional(),
});
export type DecisionOptionWire = z.infer<typeof DecisionOptionWireSchema>;

const RunLinkSchema = z.strictObject({ runId: RunIdSchema, day: LocalDateSchema });

export const DecisionAnswerWireSchema = z.strictObject({
  optionId: Text,
  label: Text,
  at: IsoInstantSchema,
  actor: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("person"), name: Text.optional() }),
    z.strictObject({ kind: z.literal("assistant"), onBehalfOf: z.strictObject({ name: Text.optional() }) }),
  ]),
  evidence: RunLinkSchema.optional(),
}).refine(answer => answer.evidence === undefined || answer.actor.kind === "assistant" && answer.optionId === "saved");
export type DecisionAnswerWire = z.infer<typeof DecisionAnswerWireSchema>;

export const RunDecisionWireSchema = z.strictObject({
  type: RunDecisionTypeSchema,
  title: Text,
  context: Text.optional(),
  earlierRun: RunLinkSchema.optional(),
  choiceLabel: Text.optional(),
  spreadsheetDifferences: z.array(z.strictObject({
    source: Text, rows: z.array(z.strictObject({ label: Text, run: Text, spreadsheet: z.string() })).min(1),
  })).min(1).optional(),
  options: z.array(DecisionOptionWireSchema),
  answer: DecisionAnswerWireSchema.optional(),
}).superRefine((decision, context) => {
  const choices = decision.options.filter(option => !(option.send.via === "row-action" && option.id === "cancel-run"));
  if (choices.length > 1 && decision.choiceLabel === undefined) context.addIssue({ code: "custom", path: ["choiceLabel"], message: "a decision with several choices serves its choiceLabel" });
  const ids = decision.options.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["options"], message: "decision option ids must be unique" });
  const keys = decision.options.flatMap(({ send }) => send.via === "action" ? [send.actionKey] : []);
  if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", path: ["options"], message: "decision action keys must be unique" });
  if (decision.options.filter(option => option.recommended).length > 1) context.addIssue({ code: "custom", path: ["options"], message: "at most one option is recommended" });
  if (decision.answer !== undefined && !ids.includes(decision.answer.optionId)) {
    context.addIssue({ code: "custom", path: ["answer", "optionId"], message: "the answer must name a declared option" });
  }
  if ((decision.type === "cancelling" || decision.type === "stalled") && decision.options.length > 0) context.addIssue({ code: "custom", path: ["options"], message: "a cancelling or interrupted run is a line, with no options" });
});
export type RunDecisionWire = z.infer<typeof RunDecisionWireSchema>;
