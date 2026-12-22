import { z } from "zod";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { workflowArgument } from "../../workflow-selection.js";
import { AssistantToolRefusal, type AssistantPlugin } from "../plugin.js";
import { AssistantWorkflowFactSchema, type AssistantWorkflowFacts } from "./facts.js";
import { HelpSearchResult, searchHelp, WORKFLOW_HELP_SOURCE } from "./help-search.js";

const WorkflowDescription = AssistantWorkflowFactSchema.extend({ source: z.literal(WORKFLOW_HELP_SOURCE) });

export function workflowsPlugin(facts: () => AssistantWorkflowFacts): AssistantPlugin {
  const helpPrefix = "help: ";
  const parameters = z.strictObject({ workflow: z.union([z.string().min(1).max(80), z.string().max(240).startsWith(helpPrefix)]) });
  return { domain: "workflows", tools: [{
    kind: "read", tier: "read", name: "describe_workflow",
    description: "Look up local Relay help for a screen, button, setting, term, error or workflow. Set workflow to help: followed by a short topic, or use the served " +
      "workflow ID for exact input, steps and start/rerun facts. Help answers should cite the returned source by name and ask the question when matches are ambiguous or missing. "
      + "Workflow facts describe supported entry points only. Fresh start, current access and retained-run rerun eligibility are separate.",
    parameters, output: z.union([WorkflowDescription, HelpSearchResult]),
    privacy: ["id", "label", "summary", "category", "input.placeholder", "input.entries", "input.fields[]", "input.examples[].label", "input.examples[].text",
      "input.examples[].note", "steps[].label", "steps[].description", "omittableSteps[]", "matches[].title", "matches[].source",
      "matches[].detail", "matches[].workflowId", "question"].map(path => ({ path, origin: "repository-authored" as const })),
    async invoke(value, context) {
      const { workflow } = parameters.parse(value);
      const served = facts().facts;
      if (workflow.startsWith(helpPrefix)) return JsonValueSchema.parse(searchHelp(workflow.slice(helpPrefix.length), served, context.screen));
      const id = workflowArgument(workflow, served);
      const found = served.find(entry => entry.id === id);
      if (found === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
      return JsonValueSchema.parse({ ...found, source: WORKFLOW_HELP_SOURCE });
    },
  }] };
}
