import type { z } from "zod";
import type { ActionDescriptorWire } from "../actions.js";
import type { RunDecisionWire } from "../run-decision.js";

/** Every `action` option of a served decision names an action served beside it, so a decision never offers an unreachable control. */
export function refineDecisionActions(decision: RunDecisionWire | undefined, actions: readonly Pick<ActionDescriptorWire, "key">[], context: z.RefinementCtx, path: (string | number)[]): void {
  if (decision === undefined) return;
  const keys = new Set(actions.map(({ key }) => key));
  const named = decision.options.flatMap(({ send }) => send.via === "action" ? [send.actionKey] : []);
  if (named.some(key => !keys.has(key))) context.addIssue({ code: "custom", path, message: "a decision option must name an action served on the same section" });
}
