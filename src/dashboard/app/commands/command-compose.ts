import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { safeParseCommand } from "../../../rules/commands/parse-command.js";
import type { ActionTarget } from "../../surfaces/shared/actions/actions.js";
import type { CommandAction, CommandContext, ComposedCommand } from "./command-dispatch.js";

export type ComposeInput = Readonly<{
  action: CommandAction;
  target: ActionTarget;
  context: CommandContext;
  envelope: Readonly<{ commandId: string; requestedAt: string; requestedBy: string; source: string }>;
}>;

export const ready = (request: unknown): ComposedCommand => ({ state: "ready", request });
export const refused = (reason: string): ComposedCommand => ({ state: "refused", reason });

export function sameServed(left: unknown, right: unknown): boolean {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

export function parsedCommand(request: unknown, reason: string): ComposedCommand {
  const parsed = safeParseCommand(request);
  return parsed.success ? ready(parsed.data) : refused(reason);
}
