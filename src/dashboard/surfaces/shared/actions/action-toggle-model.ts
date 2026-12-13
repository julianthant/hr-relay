import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";

export function isToggle(action: ActionDescriptorWire): action is Extract<ActionDescriptorWire, { kind: "command" }> {
  return action.kind === "command" && (action.command === "pause" || action.command === "resume");
}
