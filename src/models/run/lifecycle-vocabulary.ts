import { z } from "zod";

export const SpanOutcomeWireSchema = z.enum([
  "done", "failed", "cancelled", "discarded", "skipped", "interrupted", "superseded",
]);
export const RunOutcomeSchema = SpanOutcomeWireSchema.exclude(["skipped"]);
export const RequeueCauseSchema = z.enum(["reassign", "bump", "recovery", "provider-capacity"]);
export const TerminalNotRunReasonSchema = z.enum([
  "condition-false",
  "branch-not-selected",
  "operator-asserted",
  "step-omitted",
  "required-evidence-unavailable",
]);
