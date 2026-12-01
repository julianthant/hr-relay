import { operatorValueSpans } from "./references.js";

type Workflow = Readonly<{ id: string; label: string }>;
// The catalog supplies workflow names; these two also share colloquial UCPath requests.
const lookup = "person-lookup", ucpath = "ucpath-check";
export const workflowWords = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const names = ({ id, label }: Workflow) => [workflowWords(id), workflowWords(label)];
const hasPhrase = (text: string, phrase: string) => ` ${text} `.includes(` ${phrase} `);

export function workflowArgument(value: string, workflows: readonly Workflow[]): string | undefined {
  const id = workflows.find(workflow => workflow.id === value)?.id;
  if (id !== undefined) return id;
  const normalized = workflowWords(value);
  const matching = workflows.filter(workflow => names(workflow).includes(normalized));
  return matching.length === 1 ? matching[0].id : undefined;
}

/** Resolve a workflow request using only the latest operator wording and the served catalog. */
export function requestedWorkflows(operatorText: string, workflows: readonly Workflow[]): readonly Workflow[] {
  const text = workflowWords(operatorValueSpans(operatorText).join(" "))
    .replace(/^(?:(?:please|(?:can|could|would|will) you|i (?:want|need|d like)(?: you)? to) )+/u, "");
  if (/\b(?:don t|do not|should i|instead of)\b/u.test(text)) return [];
  const named = workflows.filter(workflow => names(workflow).some(name => hasPhrase(text, name)));
  const checkUcpath = /\bcheck (?:in )?ucpath\b/u.test(text);
  const lookUp = /\b(?:lookup|look(?: [\p{L}\p{N}]+){0,4} up|find (?:the |a )?person)\b/u.test(text);
  const personCheck = /^check\b/u.test(text) && (text === "check"
    || /^check (?:on |for |if |whether )?(?:the )?(?:employment|employee|job|person|termination|eid|ucpath)\b/u.test(text));
  const asksToStart = /^(?:start|run|use|prepare|dry run|perform|do(?! you\b)|check (?:in )?ucpath|look up|look .* up|lookup|find)\b/u.test(text)
    || personCheck || named.some(workflow => names(workflow).some(name => text === name
      || (text.startsWith(`${name} `) && /^(?:(?:for|with|on)\b|please$)/u.test(text.slice(name.length + 1)))));
  if (!asksToStart) return [];
  if (checkUcpath || named.length > 0) {
    const lookupAlternative = checkUcpath && lookUp && /\b(?:or|and|then|followed by)\b/u.test(text);
    return workflows.filter(workflow => named.includes(workflow) || (checkUcpath && workflow.id === ucpath) || (lookupAlternative && workflow.id === lookup));
  }
  if (personCheck || (lookUp && hasPhrase(text, "ucpath"))) {
    const overlapping = workflows.filter(workflow => workflow.id === lookup || workflow.id === ucpath);
    return overlapping.length > 1 ? overlapping : [];
  }
  return lookUp ? workflows.filter(workflow => workflow.id === lookup) : [];
}

export function workflowQuestion(choices: readonly Workflow[]): string {
  return choices.length < 2 ? "Which workflow should I use?"
    : `Should I use ${choices.map(choice => choice.label).sort().join(" or ")}?`;
}
