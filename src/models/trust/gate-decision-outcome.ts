import { z } from "zod";
import { OperatorGateResolutionSchema } from "../workflow/gates.js";

export const GateDecisionOutcomeSchema = z.enum([
  "taken", "not-taken", "blocked", ...OperatorGateResolutionSchema.options,
]);
