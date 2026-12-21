import { z } from "zod";
import { StartCommandRequestSchema } from "../../rules/commands/commands.js";
import { CommandIdSchema, FingerprintSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";

export function startCommandFingerprint(command: z.infer<typeof StartCommandRequestSchema>): string {
  const { requestedAt: _requestedAt, source: _source, ...intent } = StartCommandRequestSchema.parse(command);
  return sha256Hex(canonicalJsonStringify(intent));
}

const StartReceiptTargetSchema = z.discriminatedUnion("family", [
  StartCommandRequestSchema.shape.target.extend({ family: z.literal("start") }),
  z.strictObject({ family: z.literal("run"), runId: RunIdSchema }),
]);

export const StartCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({
    state: z.literal("recorded"),
    commandFingerprint: FingerprintSchema,
    dryRun: z.boolean(),
    result: z.strictObject({
      state: z.enum(["applied", "already-applied"]),
      commandId: CommandIdSchema,
      affectedTargets: z.array(StartReceiptTargetSchema).refine(targets => {
        const starts = targets.filter(target => target.family === "start");
        const runs = targets.filter(target => target.family === "run");
        return starts.length === 1 && runs.length > 0 && new Set(runs.map(run => run.runId)).size === runs.length;
      }, "a Start receipt requires one plan and distinct affected runs"),
    }),
  }),
]);

export type StartCommandResultWire = z.infer<typeof StartCommandResultWireSchema>;
