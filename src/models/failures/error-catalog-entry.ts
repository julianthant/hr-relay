import { z } from "zod";

export const EmptyParametersSchema = z.strictObject({});

export function catalogEntry<const Parameters extends z.ZodTypeAny>(text: string, parameters: Parameters) {
  return Object.freeze({ text, parameters });
}
