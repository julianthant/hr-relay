import { z } from "zod";
import type { createAssistantRunWatcher } from "../../run-watcher.js";
import { AssistantChangeOutput, AssistantToolRefusal, referenceSchema, type AssistantPlugin } from "../plugin.js";

const parameters = z.strictObject({ action: z.enum(["add", "remove"]), target: z.enum(["run", "batch"]), run: referenceSchema("R") });
const intents = {
  add: /^(?:please\s+)?(?:(?:watch|track|follow|keep watching)\s+|(?:tell|notify|alert|ping) me when\s+|let me know when\s+)/iu,
  remove: /^(?:please\s+)?(?:(?:unwatch|stop watching|stop tracking|stop following|stop notifying me about)\s+|(?:remove|cancel) (?:the|this|my) watch\b)/iu,
};

export function watcherPlugin(watcher: Pick<ReturnType<typeof createAssistantRunWatcher>, "change">): AssistantPlugin {
  return { domain: "watcher", tools: [{ kind: "change", tier: "write-local", name: "change_run_watch",
    description: "Add or remove a local watch only when the operator asks to watch a run or to be told when it changes. Use a run reference from the selected run or find_runs. For a batch, supply a run in that batch. Relay posts each relevant state in this chat.",
    parameters, output: AssistantChangeOutput, privacy: [],
    async change(value, context) {
      const { action, target, run } = parameters.parse(value);
      if (!intents[action].test(context.operatorText.trim())) throw new AssistantToolRefusal("ASSISTANT_EDIT_REFUSED");
      const entry = context.references.resolve(run, ["R"]);
      return () => {
        context.assertRetainedCurrent();
        return watcher.change(context.acceptedTurn.conversationId, entry.target, target, action);
      };
    },
  }] };
}
