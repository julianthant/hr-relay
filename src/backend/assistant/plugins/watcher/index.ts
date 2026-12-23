import { z } from "zod";
import { AssistantReferenceError } from "../../references.js";
import type { createAssistantRunWatcher } from "../../run-watcher.js";
import { AssistantChangeOutput, AssistantToolRefusal, referenceSchema, type AssistantPlugin } from "../plugin.js";

const parameters = z.strictObject({ run: referenceSchema("R") });
const scope = String.raw`(?:(this|the|selected)\s+)?(run|batch)(?:\s+#?(\d+))?`;
const future = String.raw`(?:finishes|ends|fails|completes|needs (?:me|my attention|attention)|is (?:done|finished|complete|blocked)|has (?:finished|failed|ended|completed))`;
const request = (words: string) => new RegExp(`^(?:please\\s+)?${words}(?:\\s+please)?[.!?]*$`, "iu");
const intents = {
  add: [
    request(`(?:watch|track|follow|keep watching)\\s+${scope}`),
    request(`(?:(?:tell|notify|alert|ping) me|let me know) when\\s+${scope}\\s+${future}`),
  ],
  remove: [
    request(`(?:unwatch|stop watching|stop tracking|stop following|stop notifying me about)\\s+${scope}`),
    request(`(?:remove|cancel) (?:the|this|my) watch for\\s+${scope}`),
  ],
};

export const asksToWatch = (text: string): boolean => [...intents.add, ...intents.remove].some(intent => intent.test(text.trim()));

function watchIntent(text: string) {
  const add = intents.add.map(intent => intent.exec(text)).find(match => match !== null);
  const match = add ?? intents.remove.map(intent => intent.exec(text)).find(candidate => candidate !== null);
  if (match === undefined) throw new AssistantToolRefusal("ASSISTANT_WATCH_TARGET_REQUIRED");
  const [, modifier, target, ordinal] = match;
  const kind: "run" | "batch" = target.toLowerCase() === "run" ? "run" : "batch";
  const number = ordinal === undefined ? undefined : Number(ordinal);
  if (number !== undefined && (kind !== "run" || !Number.isSafeInteger(number) || number < 1)) {
    throw new AssistantToolRefusal("ASSISTANT_WATCH_TARGET_REQUIRED");
  }
  const requiresSelection = number === undefined || modifier?.toLowerCase() === "this" || modifier?.toLowerCase() === "selected";
  return { add, kind, number, requiresSelection };
}

export function watcherPlugin(watcher: Pick<ReturnType<typeof createAssistantRunWatcher>, "change">): AssistantPlugin {
  return { domain: "watcher", tools: [{ kind: "change", tier: "write-local", name: "change_run_watch",
    description: "Change a watch only when the operator asks to watch, be told about future changes, or stop watching. Supply the selected run or the run explicitly named. Relay reads the scope and action from the operator's words.",
    parameters, output: AssistantChangeOutput, privacy: [],
    async change(value, context) {
      const { run } = parameters.parse(value);
      const text = context.operatorText.trim();
      const { add, kind, number, requiresSelection } = watchIntent(text);
      const selected = requiresSelection ? context.selectedRunId : undefined;
      if (requiresSelection && selected === undefined) throw new AssistantToolRefusal("ASSISTANT_WATCH_TARGET_REQUIRED");
      let runId: string;
      try { runId = context.references.resolve(run, ["R"]).target; }
      catch (error) {
        if (error instanceof AssistantReferenceError) throw new AssistantToolRefusal("ASSISTANT_WATCH_TARGET_REQUIRED");
        throw error;
      }
      return () => {
        context.assertRetainedCurrent();
        return watcher.change(context.acceptedTurn.conversationId, runId, { kind, action: add === undefined ? "remove" : "add", selected, number });
      };
    },
  }] };
}
