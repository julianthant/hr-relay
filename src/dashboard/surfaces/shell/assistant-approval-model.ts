import type { AssistantModelPreference } from "../../../models/config/assistant-model-preference.js";

export interface AssistantModelChoice {
  readonly models: ReadonlyArray<{ readonly slug: string }>;
  readonly choose: (preference: AssistantModelPreference) => Promise<void>;
}
