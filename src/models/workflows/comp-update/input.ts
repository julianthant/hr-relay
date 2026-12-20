import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const CompensationInput = z.strictObject({ emplId: EidSchema });
export const CompensationCanonicalInput = defineCanonicalInput(CompensationInput, CompensationInput, [{ emplId: PERSON_LOOKUP_EXAMPLE_EID }]);
