import { z } from "zod";
import { deepFreeze } from "../../../../rules/validation/immutability.js";

const PersonOrgDetailRecipeSchema = z.strictObject({
  employmentInstance: z.string(),
  employmentDateIds: z.strictObject({ startDate: z.string(), terminationDate: z.string(), terminationReason: z.string() }),
});
export type PersonOrgDetailRecipe = z.infer<typeof PersonOrgDetailRecipeSchema>;

export const UCPATH_PERSON_ORG_DETAIL_RECIPE = deepFreeze(PersonOrgDetailRecipeSchema.parse({
  employmentInstance: 'table[id^="ACE_$ICField94$"]',
  employmentDateIds: {
    startDate: "PER_INST_EMP_VW_LAST_HIRE_DT$", terminationDate: "PER_INST_EMP_VW_TERMINATION_DT$",
    terminationReason: "PER_INST_EMP_VW_DESCR$",
  },
}));
