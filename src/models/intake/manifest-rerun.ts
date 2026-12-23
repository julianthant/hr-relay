import { z } from "zod";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, ItemIdSchema } from "../../rules/identity/ids.js";

export const ValidRowSchema = z.strictObject({
  sourceRow: z.number().int().positive(),
  itemId: ItemIdSchema,
  inputHash: FingerprintSchema,
  parsedInput: JsonValueSchema,
});

export const RerunDiffSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("same-plan") }),
  z.strictObject({
    kind: z.literal("changed"),
    changes: z.array(z.strictObject({
      what: z.enum(["source-artifact", "mapping", "intake-projection", "workflow-contract", "canonical-input-schema"]),
      was: z.string().min(1),
      now: z.string().min(1),
    })),
    added: z.array(ValidRowSchema),
    removed: z.array(ValidRowSchema),
    changedInputs: z.array(z.strictObject({
      itemId: ItemIdSchema,
      sourceRow: ValidRowSchema.shape.sourceRow,
      beforeInputHash: FingerprintSchema,
      afterInputHash: FingerprintSchema,
      beforeInput: JsonValueSchema,
      afterInput: JsonValueSchema,
    }).refine(
      (change) => change.beforeInputHash !== change.afterInputHash,
      { message: "a changed input names different before and after hashes" },
    )),
  }).superRefine((diff, context) => {
    if (
      diff.changes.length === 0
      && diff.added.length === 0
      && diff.removed.length === 0
      && diff.changedInputs.length === 0
    ) {
      context.addIssue({
        code: "custom",
        message: "a changed rerun diff names an axis change, an added item, a removed item, or changed input",
      });
    }
    const addedItemIds = new Set(diff.added.map((row) => row.itemId));
    if (addedItemIds.size !== diff.added.length) {
      context.addIssue({ code: "custom", path: ["added"], message: "added repeats a stable item identity" });
    }
    const removedItemIds = new Set(diff.removed.map((row) => row.itemId));
    if (removedItemIds.size !== diff.removed.length) {
      context.addIssue({ code: "custom", path: ["removed"], message: "removed repeats a stable item identity" });
    }
    const changedItemIds = new Set(diff.changedInputs.map((change) => change.itemId));
    if (changedItemIds.size !== diff.changedInputs.length) {
      context.addIssue({
        code: "custom",
        path: ["changedInputs"],
        message: "changedInputs repeats a stable item identity",
      });
    }
    for (const itemId of addedItemIds) {
      if (removedItemIds.has(itemId)) {
        context.addIssue({
          code: "custom",
          path: ["added"],
          message: `stable item ${itemId} cannot be both added and removed`,
        });
      }
    }
    for (const itemId of changedItemIds) {
      if (addedItemIds.has(itemId) || removedItemIds.has(itemId)) {
        context.addIssue({
          code: "custom",
          path: ["changedInputs"],
          message: `stable item ${itemId} cannot be changed input and added or removed`,
        });
      }
    }
  }),
]);
export type RerunDiff = z.infer<typeof RerunDiffSchema>;

export const EnqueueReadinessSchema = z.discriminatedUnion("ready", [
  z.strictObject({ ready: z.literal(true), enqueueCount: z.number().int().positive() }),
  z.strictObject({
    ready: z.literal(false),
    reason: z.enum(["no-valid-rows", "unresolved-rejections"]),
    message: z.string().min(1),
    unresolvedRows: z.array(z.number().int().positive()),
  }),
]);
export type EnqueueReadiness = z.infer<typeof EnqueueReadinessSchema>;
