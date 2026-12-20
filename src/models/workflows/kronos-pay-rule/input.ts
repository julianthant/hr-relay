import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const PayRuleInput = z.strictObject({ emplId: EidSchema });
export const PayRuleCanonicalInput = defineCanonicalInput(PayRuleInput, PayRuleInput, [{ emplId: "10000001" }]);
