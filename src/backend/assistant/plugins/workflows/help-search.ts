import type { AssistantScreen } from "../../../../models/dashboard/assistant.js";
import { z } from "zod";
import { operatorValueSpans } from "../../references.js";
import { workflowWords } from "../../workflow-selection.js";
import { AssistantWorkflowFactSchema, type AssistantWorkflowFact } from "./facts.js";
import { codeHelp, codeLabels, helpTopics, isUpperCodeLabel, readinessErrorHelp } from "./help-corpus.js";

const Match = z.strictObject({
  title: z.string(),
  source: z.string(),
  detail: z.string(),
  workflowId: z.string().nullable(),
  start: AssistantWorkflowFactSchema.shape.start.nullable(),
});
export const HelpSearchResult = z.strictObject({
  status: z.enum(["found", "ambiguous", "missing"]),
  matches: z.array(Match).max(3),
  question: z.string().nullable(),
});

type HelpMatch = z.infer<typeof Match>;
const ignore = new Set("a an and are can could do does for how i in is it me my of on or the this to want what where which with would you".split(" "));
const aliases: Readonly<Record<string, string>> = {
  "person-lookup": "look up a person person search",
  "ucpath-check": "check ucpath",
  "emergency-contact": "ec",
  "work-study": "work study",
  "onboarding": "hiring hire",
};
export const WORKFLOW_HELP_SOURCE = "Assistant → What it can do per workflow";
const words = (text: string) => workflowWords(text).split(" ").filter(word => word !== "" && !ignore.has(word));

function workflowEntry(fact: AssistantWorkflowFact) {
  const { id, label, category, summary, steps, start } = fact;
  return {
    match: { title: label, source: WORKFLOW_HELP_SOURCE, detail: summary ?? label, workflowId: id, start },
    terms: `${id} ${category} ${aliases[id] ?? ""}`,
    context: steps.map(step => `${step.label} ${step.description ?? ""}`).join(" "),
  };
}

function rank(query: readonly string[], entry: { match: HelpMatch; terms: string; context: string }, minimumMatches: number) {
  const title = new Set(words(entry.match.title));
  const terms = new Set(words(entry.terms));
  const detailWords = words(`${entry.match.detail} ${entry.context}`);
  const detail = new Set(detailWords);
  const weights = query.map(word => title.has(word) ? 4 : terms.has(word) ? 3 : detail.has(word) ? 1 : 0);
  if (weights.filter(weight => weight > 0).length < minimumMatches) return 0;
  const phrase = ` ${query.join(" ")} `;
  const exact = [[...title], words(entry.terms), detailWords].some(tokens => ` ${tokens.join(" ")} `.includes(phrase));
  return weights.reduce<number>((total, weight) => total + weight, 0) + (exact && query.length > 1 ? 4 : 0);
}

type SearchResult = z.infer<typeof HelpSearchResult>;
const missing = (): SearchResult => ({ status: "missing", matches: [], question: "Which screen, workflow, or error label do you mean?" });

function settled(found: readonly HelpMatch[]): SearchResult {
  const matches = found.slice(0, 3);
  if (matches.length === 1) return { status: "found", matches, question: null };
  return { status: "ambiguous", matches, question: `Do you mean ${matches.map(entry => entry.title).join(" or ")}?` };
}

const topicMatch = ({ title, source, detail }: Omit<HelpMatch, "workflowId" | "start">): HelpMatch => ({ title, source, detail, workflowId: null, start: null });

function exactHelp(text: string): SearchResult | undefined {
  const sentence = readinessErrorHelp(text);
  if (sentence !== undefined) return settled([topicMatch(sentence)]);
  const codes = codeLabels(text).map(token => ({ token, topic: codeHelp(token) })).filter(({ token, topic }) => topic !== undefined || isUpperCodeLabel(token));
  if (codes.length === 0) return undefined;
  const topics = new Map(codes.flatMap(({ topic }) => topic === undefined ? [] : [[topic.title, topicMatch(topic)] as const]));
  return codes.some(({ topic }) => topic === undefined) ? missing() : settled([...topics.values()]);
}

export function searchHelp(value: string, facts: readonly AssistantWorkflowFact[], screen?: AssistantScreen): SearchResult {
  const text = operatorValueSpans(value).join(" ");
  const exact = exactHelp(text);
  if (exact !== undefined) return exact;
  const query = [...new Set(words(text))];
  const entries = [...facts.map(workflowEntry), ...helpTopics.map(({ terms, ...topic }) => ({
    match: { ...topic, workflowId: null, start: null }, terms, context: "",
  }))];
  const hyphenated = /^[a-z0-9]+(?:-[a-z0-9]+)+$/iu.test(text.trim());
  const phrase = `-${text.trim().toLowerCase()}-`;
  const knownWorkflow = facts.some(({ id }) => phrase.includes(`-${id}-`));
  const knownTopic = helpTopics.some(({ title }) => {
    const normalized = workflowWords(title).replaceAll(" ", "-");
    return normalized.includes("-") && phrase.includes(`-${normalized}-`);
  });
  const minimumMatches = hyphenated && !knownWorkflow && !knownTopic ? query.length : Math.ceil(query.length * 0.6);
  const ranked = query.length === 0 ? [] : entries.map(entry => ({ match: entry.match, score: rank(query, entry, minimumMatches) }))
    .filter(entry => entry.score >= Math.max(2, query.length))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (best === undefined) return missing();
  const nearby = ranked.filter(entry => best.score - entry.score <= 1).map(entry => entry.match);
  const prefixes: Record<AssistantScreen, string> = { "run-checks": "Run dialog → Checks", "run-logs": "Queue → Run → Logs",
    queue: "Dashboard → Queue", spreadsheets: "Settings → Spreadsheets", explorer: "Settings → Explorer", analytics: "Settings → Analytics" };
  const scoped = screen === undefined ? [] : nearby.filter(entry => entry.source.startsWith(prefixes[screen]));
  return settled(scoped.length === 1 ? scoped : nearby);
}
