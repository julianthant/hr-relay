import { z } from "zod";
import type { AssistantInline, AssistantReplyPart } from "../../../../models/dashboard/assistant.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { FAILURE_PATTERN_EXAMPLE_LIMIT, FAILURE_PATTERN_GROUP_LIMIT, failurePatternInput, failurePatternResult, type FailurePatternInput } from "../../../runs/queries/failure-patterns.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantToolContext } from "../plugin.js";

const output = failurePatternResult.extend({
  groups: failurePatternResult.shape.groups.element.extend({
    reason: z.string().min(1),
    runs: z.array(referenceSchema("R")).min(1).max(FAILURE_PATTERN_EXAMPLE_LIMIT),
  }).array().max(FAILURE_PATTERN_GROUP_LIMIT),
});

type PatternResult = z.infer<typeof failurePatternResult>;
type Report = Readonly<{ modelText: string; parts: AssistantReplyPart[] }>;
const replies = new WeakMap<AssistantToolContext, Report>();
export const failurePatternReply = (context: AssistantToolContext): Report | undefined => replies.get(context);
const countOfRuns = (count: number) => `${String(count)} ${count === 1 ? "run" : "runs"}`;
const plain = (text: string) => ({ kind: "plain" as const, text });

function report(result: PatternResult, { workflow, range }: FailurePatternInput): Report {
  const period = range === "today" ? "today" : `in the last ${String(range)} days`;
  if (result.groups.length === 0) {
    const sentence = `Nothing failed ${period}.`;
    return { modelText: sentence, parts: [{ kind: "text", runs: [plain(sentence)] }] };
  }
  const lead = range === "today" ? "Today, " : `In the last ${String(range)} days, `;
  const total = `${countOfRuns(result.live + result.dry)} failed`;
  const split = result.dry > 0 ? ` (${String(result.live)} real, ${String(result.dry)} dry)` : "";
  const tail = result.more ? `${split}. Here are the 10 largest groups by step and reason:` : `${split}, by step and reason:`;
  const lines: string[] = [];
  const items = result.groups.map(group => {
    const step = workflow === null ? `${group.workflowLabel} · ${group.step}` : group.step;
    const detail = ` · ${operatorFailureSentence(group.code)} · ${countOfRuns(group.count)}${group.dryRun ? " (dry run)" : ""}`;
    lines.push(`- ${step}${detail}`);
    const links = group.runs.flatMap(({ runId, day, number }, index): AssistantInline[] => [
      ...(index === 0 ? [] : [plain(", ")]),
      { kind: "link", label: number === null ? `Run on ${day}` : `Run ${String(number)}`, target: { kind: "run", runId, day, section: "failure" } },
    ]);
    return [{ kind: "bold" as const, text: step }, plain(`${detail} — `), ...links];
  });
  return { modelText: [`${lead}${total}${tail}`, ...lines].join("\n"),
    parts: [{ kind: "text", runs: [plain(lead), { kind: "bold", text: total }, plain(tail)] }, { kind: "bullets", items }] };
}

export function failurePatternsPlugin(read: (input: FailurePatternInput, signal: AbortSignal) => Promise<PatternResult>,
  hasWorkflow: (id: string) => boolean): AssistantPlugin {
  return { domain: "failure-patterns", tools: [{
    kind: "read", tier: "read", name: "report_failure_patterns", parameters: failurePatternInput, output,
    description: "Use only when asked for failure patterns or why runs are failing across a period. Use today, 7 or 30 Pacific days and a workflow ID or null for all workflows. This is a report. After the result, answer without calling another tool.",
    privacy: ["workflowLabel", "step", "reason"].map(field => ({ path: `groups[].${field}`, origin: "repository-authored" })),
    async invoke(value, context) {
      const input = failurePatternInput.parse(value);
      if (input.workflow !== null && !hasWorkflow(input.workflow)) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
      const result = await read(input, context.signal);
      context.assertCurrent();
      const { groups, ...counts } = result;
      const modelResult = output.parse({ ...counts, groups: groups.map(({ runs, ...group }) => ({
        ...group, reason: operatorFailureSentence(group.code),
        runs: runs.map(({ runId, day, version }) => context.references.issue("R", runId, `Run on ${day}`, { expand: runId, version })),
      })) });
      replies.set(context, report(result, input));
      return modelResult;
    },
  }] };
}
