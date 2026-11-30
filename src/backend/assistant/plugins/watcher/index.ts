import { z } from "zod";
import type { createAssistantRunWatcher } from "../../run-watcher.js";
import { AssistantChangeOutput, AssistantToolRefusal, referenceSchema, type AssistantPlugin } from "../plugin.js";

const parameters = z.strictObject({ action: z.enum(["add", "remove"]), target: z.enum(["run", "batch"]), run: referenceSchema("R") });
const scope = String.raw`(?:this\s+|the\s+|selected\s+)?(run|batch)(?:\s+#?(\d+))?`;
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

export function watcherPlugin(watcher: Pick<ReturnType<typeof createAssistantRunWatcher>, "change">): AssistantPlugin {
  return { domain: "watcher", tools: [{ kind: "change", tier: "write-local", name: "change_run_watch",
    description: "Add or remove a local watch only when the operator asks to watch a run or to be told when it changes. Use a run reference from the selected run or find_runs. For a batch, supply a run in that batch. Relay posts each relevant state in this chat.",
    parameters, output: AssistantChangeOutput, privacy: [],
    async change(value, context) {
      const { action, target, run } = parameters.parse(value);
      const text = context.operatorText.trim();
      const match = intents[action].map(intent => intent.exec(text)).find(result => result?.[1]?.toLowerCase() === target);
      if (match === undefined || match === null) throw new AssistantToolRefusal("ASSISTANT_EDIT_REFUSED");
      const runNumber = match[2] === undefined ? undefined : Number(match[2]);
      if (runNumber !== undefined && (target !== "run" || !Number.isSafeInteger(runNumber) || runNumber < 1)) {
        throw new AssistantToolRefusal("ASSISTANT_EDIT_REFUSED");
      }
      const entry = context.references.resolve(run, ["R"]);
      return () => {
        context.assertRetainedCurrent();
        return watcher.change(context.acceptedTurn.conversationId, entry.target, target, action, runNumber);
      };
    },
  }] };
}
