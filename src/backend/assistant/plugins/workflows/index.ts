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
    description: "Use help: TOPIC for Relay screens, buttons, settings, terms or errors, or a served workflow ID for inputs, steps and start/rerun facts. " +
      "Cite the source and ask the returned question for missing or ambiguous matches. Entry points do not prove access, fresh start or rerun eligibility.",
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
