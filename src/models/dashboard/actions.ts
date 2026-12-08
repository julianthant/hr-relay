/** Server-authored action descriptors: the ONLY source a surface may render a run control from — a control the server did not describe is unreachable, not hidden. */
import { z } from "zod";
import { WriteIntentIdSchema, WriteAttemptIdSchema, FingerprintSchema } from "../../rules/identity/ids.js";
import { ParkedWriteCheckTargetSchema, WorkbookRowChoiceTargetSchema, WorkbookReferenceRowChoiceTargetSchema } from "../../rules/commands/commands.js";
import { OperatorGateResolutionSchema } from "../workflow/gates.js";
import { BasicRunCommandKindSchema } from "../run/lifecycle-command.js";

export const ActionPlacementSchema = z.enum(["footer", "banner", "outcome", "menu", "data", "review"]);
export const ActionIntentSchema = z.enum(["primary", "neutral", "destructive", "violet", "success", "info", "warning"]);
export const ActionIconKeySchema = z.enum(["retry", "cancel", "bump", "archive", "delete", "review", "resolve", "rename", "external", "drill", "pause", "resume"]);
/** The command verbs a served action may name; parked-write decisions are INTENT-scoped rather than run-scoped, and every verb on this list has a durable reason it is here. */
export const ActionCommandKeySchema = z.enum([
  ...BasicRunCommandKindSchema.options, "rename", "archive", "delete", "resolve-gate",
  "recheck-write", "resolve-write-absent", "fail-read-back", "check-parked-write",
  "resolve-workbook-row", "resolve-workbook-reference-row",
]);

/** Parked-write actions bind the exact intent generation and original attempt. */
export const ActionWriteTargetSchema = z.strictObject({
  writeIntentId: WriteIntentIdSchema,
  intentGeneration: z.number().int().positive(),
  writeAttemptId: WriteAttemptIdSchema,
  bindingProofDigest: FingerprintSchema,
  occurrenceKeyDigest: FingerprintSchema,
});

export const ActionConfirmWireSchema = z.strictObject({
  title: z.string().min(1),
  /** names the casualties in the operator's own terms */
  body: z.string().min(1).optional(),
  confirmLabel: z.string().min(1),
  tone: z.enum(["destructive", "neutral"]),
});

const ActionBaseFields = {
  /** stable within a row */
  key: z.string().min(1),
  label: z.string().min(1),
  /** long-form copy — rendered under the label where a placement allows it */
  detail: z.string().min(1).optional(),
  intent: ActionIntentSchema,
  icon: ActionIconKeySchema.optional(),
  placement: z.array(ActionPlacementSchema).min(1),
} as const;

export const ActionDescriptorWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...ActionBaseFields,
    kind: z.literal("command"),
    command: ActionCommandKeySchema,
    /** CAS — the row version the surface the operator is holding was projected at */
    expectedVersion: z.number().int().positive(),
    confirm: ActionConfirmWireSchema.optional(),
    /** the typed resolution this gate option records (`resolve-gate` only) */
    resolution: OperatorGateResolutionSchema.optional(),
    /** The parked intent and original write occurrence. */
    writeTarget: ActionWriteTargetSchema.optional(),
    /** The idle worker and held run authority for `check-parked-write`. */
    checkTarget: ParkedWriteCheckTargetSchema.optional(),
    workbookTarget: WorkbookRowChoiceTargetSchema.optional(),
    referenceTarget: WorkbookReferenceRowChoiceTargetSchema.optional(),
  }),
  z.strictObject({
    ...ActionBaseFields,
    kind: z.literal("navigation"),
    navigate: z.union([
      z.strictObject({ kind: z.enum(["self", "panel", "drill"]), runId: z.string().min(1).optional() }),
      z.strictObject({ kind: z.literal("rerun"), expectedVersion: z.number().int().positive() }),
    ]),
  }),
]).superRefine((action, context) => {
  if (action.kind !== "command") return;
  const scoped = action.command === "recheck-write" || action.command === "resolve-write-absent" || action.command === "fail-read-back" || action.command === "check-parked-write";
  if ((action.command === "check-parked-write") !== (action.checkTarget !== undefined)) {
    context.addIssue({ code: "custom", path: ["checkTarget"], message: "only held checks require their exact worker and parked-write target" });
  }
  if ((action.command === "resolve-workbook-row") !== (action.workbookTarget !== undefined)) {
    context.addIssue({ code: "custom", path: ["workbookTarget"], message: "only a workbook row choice requires its retained receipt and live revision" });
  }
  if ((action.command === "resolve-workbook-reference-row") !== (action.referenceTarget !== undefined)) {
    context.addIssue({ code: "custom", path: ["referenceTarget"], message: "a reference row choice requires its captured reference and live revision" });
  }
  // Every parked-write action requires an occurrence target.
  if (scoped && action.writeTarget === undefined) {
    context.addIssue({
      code: "custom",
      path: ["writeTarget"],
      message: `${action.command} is intent-scoped and cannot be served without a write target`,
    });
  }
  if (!scoped && action.writeTarget !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["writeTarget"],
      message: `${action.command} takes no parked-write target`,
    });
  }
});

export type ActionPlacement = z.infer<typeof ActionPlacementSchema>;
export type ActionIntent = z.infer<typeof ActionIntentSchema>;
export type ActionIconKey = z.infer<typeof ActionIconKeySchema>;
export type ActionDescriptorWire = z.infer<typeof ActionDescriptorWireSchema>;

/** The one placement filter every surface uses; never re-filter by status. */
export function actionsAt(
  actions: readonly ActionDescriptorWire[],
  placement: ActionPlacement,
): ActionDescriptorWire[] {
  return actions.filter((action) => action.placement.includes(placement));
}
