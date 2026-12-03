import { z } from "zod";
import { AssistantModelPreferenceSchema, AssistantModelSlugSchema } from "../../config/assistant-model-preference.js";

export const ASSISTANT_DEFAULT_MODEL = "gpt-6.1-sol";

export const ASSISTANT_DEFAULT_EFFORT = "medium";
export const ASSISTANT_MODEL_COMMAND = '/assistant-model';
export const AssistantModelPreferenceViewSchema = z.strictObject({
  profileId: z.uuid(), epoch: z.number().int().nonnegative(), revision: z.number().int().nonnegative(),
  preference: AssistantModelPreferenceSchema,
});
export type AssistantModelPreferenceView = z.infer<typeof AssistantModelPreferenceViewSchema>;
export const AssistantModelPreferenceRecordSchema = z.strictObject({
  format: z.literal(1), id: z.literal("current"), profileId: z.uuid(), revision: z.number().int().positive(),
  preference: AssistantModelPreferenceSchema, commandId: z.uuid(), auditId: z.uuid(), updatedAt: z.iso.datetime(),
});
export type AssistantModelPreferenceRecord = z.infer<typeof AssistantModelPreferenceRecordSchema>;

export const AssistantModelCatalogSchema = z.strictObject({
  models: z.array(z.strictObject({ slug: AssistantModelSlugSchema, displayName: z.string().min(1).max(256) })).max(256),
}).refine(value => new Set(value.models.map(model => model.slug)).size === value.models.length);
export type AssistantModelCatalog = z.infer<typeof AssistantModelCatalogSchema>;
