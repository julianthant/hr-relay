import { z } from "zod";
import { PositiveIntSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { RunVersionTargetSchema } from "./run.js";

export const ApplicationCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("application"), type: z.literal("pause-all"),
    target: z.strictObject({ runtimeGeneration: PositiveIntSchema }), payload: z.strictObject({ targets: z.array(RunVersionTargetSchema) }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("application"), type: z.literal("pause-all-and-quit"),
    target: z.strictObject({ runtimeGeneration: PositiveIntSchema }), payload: z.strictObject({ confirmed: z.literal(true), targets: z.array(RunVersionTargetSchema) }) }),
]);
