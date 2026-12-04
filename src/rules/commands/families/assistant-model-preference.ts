import { z } from "zod";
import { AssistantModelPreferenceSchema } from "../../../models/config/assistant-model-preference.js";
import { NonNegativeIntSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const AssistantModelPreferenceCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields, family: z.literal("assistant-model-preference"), type: z.literal("set-assistant-model-preference"),
  target: z.strictObject({ profileId: z.uuid(), epoch: z.number().int().nonnegative(), expectedRevision: NonNegativeIntSchema }),
  payload: AssistantModelPreferenceSchema,
});
