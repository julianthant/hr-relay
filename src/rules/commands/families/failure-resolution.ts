import { z } from "zod";
import { FailureResolutionActionSchema, FailureResolutionTargetSchema } from "../../../models/trust/failure-resolution.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const FailureResolutionCommandSchema = z.strictObject({ ...CommandEnvelopeFields,
  family: z.literal("failure-resolution"), type: z.literal("annotate-failure"),
  target: FailureResolutionTargetSchema, payload: FailureResolutionActionSchema });
export type FailureResolutionCommand = z.infer<typeof FailureResolutionCommandSchema>;
