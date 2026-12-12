import type { ExplorerReviewSpec, ExplorerSpecValue } from "../../../models/dashboard/explorer-review-spec.js";
import type { OperatorFieldDisplay } from "../../../models/workflow/presentation.js";
import { both, either, gated, type When } from "./explorer-review-gates.js";
import type { ReviewStep } from "./explorer-review-spec.js";

type Spec = ExplorerReviewSpec;
type Step = Spec["steps"][number];

function scalarAt(value: unknown, path: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(item => scalarAt(item, path)).find(item => item !== undefined);
  if (path.length === 0) return value === null || value === "" || typeof value === "object" ? undefined : value;
  if (value === null || typeof value !== "object") return undefined;
  const [head, ...rest] = path;
  const entry: unknown = Object.entries(value).find(([key]) => key === head)?.[1];
  return scalarAt(entry, rest);
}

function sampleText(value: unknown, display: OperatorFieldDisplay | undefined): string | undefined {
  if (value === undefined) return undefined;
  const shown = display?.cases.find(entry => entry.value === value)?.text;
  if (shown !== undefined) return shown;
  return typeof value === "boolean" ? (value ? "Yes" : "No") : typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function samples({ runtimeNode, decisionReads }: ReviewStep) {
  const outputSample = (references: readonly { nodeId: string; kind: "input" | "output"; fieldPath: string }[], display: OperatorFieldDisplay | undefined): string | undefined => {
    for (const reference of references) {
      if (reference.kind !== "output") continue;
      const node = runtimeNode(reference.nodeId);
      const example = node.kind === "task" ? node.uses.example : "prepare" in node ? node.prepare.uses.example : undefined;
      const sample = sampleText(scalarAt(example, reference.fieldPath.split(".")), display);
      if (sample !== undefined) return sample;
    }
    return undefined;
  };
  const byDecision = (references: readonly { nodeId: string; kind: "input" | "output"; fieldPath: string }[], display: OperatorFieldDisplay | undefined, sample: ExplorerSpecValue | undefined): ExplorerSpecValue | undefined => {
    if (display === undefined || typeof sample !== "string") return sample;
    for (const reference of references) {
      const read = reference.kind === "output" ? decisionReads.get(`${reference.nodeId}/${reference.fieldPath}`) : undefined;
      if (read === undefined) continue;
      const values = Object.fromEntries(display.cases.filter(entry => read.values.includes(String(entry.value))).map(entry => [String(entry.value), entry.text]));
      return Object.keys(values).length === 0 ? sample : { by: read.decision, values, otherwise: sample };
    }
    return sample;
  };
  return { outputSample, byDecision };
}

type ReviewPage = NonNullable<ReviewStep["review"]>["pages"][number];

function pageRows(step: ReviewStep, page: ReviewPage) {
  const { descriptor, group, sources, systemOf, known, nodeGate, run } = step;
  const { outputSample, byDecision } = samples(step);
  return page.fields.map(field => {
    const id = `${group.key}/${page.id}/${field.id}`;
    sources[id] = { origin: field.source.origin, detail: field.source.detail, reads: [field.source.read, ...field.source.chain.map(link => link.read)]
      .flatMap(read => read === undefined ? [] : [{ ...(systemOf(read.stepKey) === undefined ? {} : { system: systemOf(read.stepKey) }), step: read.stepKey, page: read.page, field: read.field }]) };
    const row = (label: string, value: ExplorerSpecValue | undefined, when: When | undefined) => {
      if (value === undefined && page.mode === "Read only") throw new Error(`workflow ${descriptor.id} review field ${field.id} on read page ${page.id} has no example value`);
      return { id: field.id, label, ...(value === undefined ? {} : { value }), source: id, ...gated(when) };
    };
    if ("operatorField" in field) {
      const operator = group.operatorFields?.find(candidate => candidate.label === field.operatorField && candidate.visibility !== "logs");
      if (operator === undefined) throw new Error(`workflow ${descriptor.id} review field ${field.id} has no visible operator field ${field.operatorField}`);
      const sample = operator.example ?? outputSample(operator.sources, operator.display);
      return row(operator.label, byDecision(operator.sources, operator.display, sample), both(known, field.when, either(known, operator.sources.map(source => nodeGate(source.nodeId)))));
    }
    if ("inputField" in field) return row(field.label, field.example, both(known, field.when, run.inputGate(field.inputField)));
    if ("constant" in field) return row(field.label, field.example ?? sampleText(field.constant.value, undefined), both(known, field.when, either(known, field.constant.nodeIds.map(nodeGate))));
    const references = "taskFields" in field ? field.taskFields : field.transactionFields;
    const display = "display" in field ? field.display : undefined;
    return row(field.label, byDecision(references, display, field.example ?? outputSample(references, display)), both(known, field.when, either(known, references.map(reference => nodeGate(reference.nodeId)))));
  });
}

export function reviewPages(step: ReviewStep, description: Step["description"], checks: Step["checks"]) {
  const { review, decisionReads, known, nodeGate, blocks } = step;
  for (const decision of review?.decisions ?? []) {
    decisionReads.set(`${decision.reads.nodeId}/${decision.reads.fieldPath}`, { decision: decision.id, values: decision.outcomes.map(outcome => outcome.value) });
  }
  for (const page of review?.pages ?? []) {
    const pageGate = both(known, page.when, either(known, page.nodeIds.map(nodeGate)));
    const rows = pageRows(step, page);
    blocks.push({ kind: "card", id: page.id, title: page.title, mode: page.mode === "Fill form" ? "fill" : "read", ...gated(pageGate), rows });
    for (const line of page.lines) {
      const when = both(known, pageGate, line.when, either(known, line.nodeIds.map(nodeGate)));
      if (line.kind === "click") blocks.push({ kind: "click", target: line.target, ...gated(when) });
      else (line.kind === "check" ? checks : description).push({ text: line.text, ...gated(when) });
    }
  }
}
