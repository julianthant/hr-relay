import { I9LookupInputSchema } from "../../systems/i9/read-section2-signer.js";
import { EidSchema } from "../../../rules/identity/ids.js";

export const I9LookupWorkflowInputSchema = I9LookupInputSchema.extend({
  verifiedEid: EidSchema.optional(),
});
