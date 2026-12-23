import { z } from "zod";
import type { JsonObject, JsonValue } from "../../rules/validation/canonical-json.js";
import { I9ReadSection2Signer } from "../systems/i9/read-section2-signer.js";
import { CRM_MANUAL_RECORDS_EXAMPLE } from "../workflows/crm-doc-download/manual-records.js";
import { OCR_MANUAL_DOCUMENT_EXAMPLE, OCR_MANUAL_PAGE_EXAMPLE } from "../workflows/ocr-page/input.js";
import { JsonFactsSchema, RequestedOmissionsSchema } from "./omission-entries.js";
import { StepOmissionFormSchema, stepOmissionFieldFactSchema, refineFacts, type FactOrigin, type StepOmissionForm } from "./omission-facts.js";
import type {
  StepOmissionCascadeRow, StepOmissionGraphView, StepOmissionPlan, StepOmissionProduceContext,
  StepOmissionRefusal, StepOmissionSpec, StepOmissionEntry, StepOmissionField, StepOmissionInput,
} from "./step-omission.js";

function factsSchema(form: StepOmissionForm, origin: FactOrigin, input?: StepOmissionInput): z.ZodObject<Record<string, z.ZodType<JsonValue>>> {
  const parsed = StepOmissionFormSchema.parse(form);
  const shape: Record<string, z.ZodType<JsonValue>> = {};
  for (const field of parsed.fields) shape[field.key] = stepOmissionFieldFactSchema(field, origin, input);
  return z.strictObject(shape).superRefine(refineFacts(parsed));
}

export function stepOmissionFactsSchema(form: StepOmissionForm) {
  return factsSchema(form, "stored");
}

export function typedStepFactsSchema(form: StepOmissionForm, input?: StepOmissionInput) {
  return factsSchema(form, "typed", input);
}

function planningState(graph: StepOmissionGraphView) {
  const asserted = new Map<string, { step: string; facts: JsonObject; produce: (context: StepOmissionProduceContext) => unknown }>();
  const omitted = new Map<string, string>();
  const manual = new Map<string, string>();
  const refusals: StepOmissionRefusal[] = [];
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const stepByNode = new Map<string, string>();
  for (const category of graph.timeline) for (const { id } of category.nodes) stepByNode.set(id, category.key);
  const specByStep = new Map(graph.stepOmissions.map((spec) => [spec.step, spec]));
  const requestedSteps = new Set<string>();
  return { graph, asserted, omitted, manual, refusals, nodeById, stepByNode, specByStep, requestedSteps };
}

type PlanningState = ReturnType<typeof planningState>;

function classifyEntry(state: PlanningState, entry: StepOmissionEntry) {
  const { graph, refusals, specByStep, requestedSteps, nodeById, asserted, manual, omitted } = state;
  const category = graph.timeline.find(({ key }) => key === entry.step);
  if (category === undefined) {
    refusals.push({ code: "unknown-step", step: entry.step, message: `step "${entry.step}" is not on this workflow's timeline` });
    return;
  }
  const spec = specByStep.get(entry.step);
  if (spec === undefined) {
    refusals.push({ code: "step-not-omittable", step: entry.step, message: `step "${entry.step}" declares no omission; it must run` });
    return;
  }
  const facts = stepOmissionFactsSchema(spec.form).safeParse(entry.facts);
  if (!facts.success) {
    const fields = facts.error.issues.map((issue) => issue.path.map(String).join(".") || "(form)");
    refusals.push({
      code: "facts-invalid", step: entry.step,
      message: `step "${entry.step}" omission facts are invalid at: ${[...new Set(fields)].join(", ")}`,
    });
    return;
  }
  requestedSteps.add(entry.step);
  const skipped = new Set(spec.skips ?? []);
  for (const { id } of category.nodes) {
    const node = nodeById.get(id);
    if (node === undefined) throw new Error(`timeline step "${entry.step}" names node "${id}", which the graph does not declare`);
    const produce = node.kind === "task" ? spec.produces[id] : undefined;
    if (produce !== undefined) asserted.set(id, { step: entry.step, facts: JsonFactsSchema.parse(facts.data), produce });
    else if (skipped.has(id)) (spec.off === "manual" ? manual : omitted).set(id, entry.step);
  }
  validateProducers(state, entry.step, spec);
}

function validateProducers({ nodeById, stepByNode }: PlanningState, step: string, spec: StepOmissionSpec) {
  for (const producedId of Object.keys(spec.produces)) {
    const owner = stepByNode.get(producedId);
    if (owner !== step) {
      throw new Error(`step "${step}" omission produces node "${producedId}", which belongs to step "${owner ?? "(none)"}"`);
    }
    if (nodeById.get(producedId)?.kind !== "task") {
      throw new Error(`step "${step}" omission produces node "${producedId}", which is not a task node; gates and transactions are never substituted`);
    }
  }
}

function checkRequiredSteps({ requestedSteps, specByStep, refusals }: PlanningState) {
  for (const step of requestedSteps) {
    for (const dependent of specByStep.get(step)?.alsoSkips ?? []) {
      if (requestedSteps.has(dependent)) continue;
      refusals.push({
        code: "dependency-omitted", step: dependent,
        message: `step "${dependent}" requires step "${step}" to run; omit "${dependent}" too, or include "${step}"`,
      });
    }
  }
}

function checkDependencies({ graph, asserted, omitted, manual, stepByNode, specByStep, refusals }: PlanningState) {
  for (const node of graph.nodes) {
    if (asserted.has(node.id) || omitted.has(node.id) || manual.has(node.id)) continue;
    for (const dependency of node.dependsOn) {
      const blockedBy = omitted.get(dependency) ?? manual.get(dependency);
      if (blockedBy === undefined) continue;
      if (specByStep.get(blockedBy)?.orderOnlyReaders?.includes(node.id) === true) continue;
      const ownStep = stepByNode.get(node.id);
      if (ownStep === undefined) throw new Error(`node "${node.id}" is on no timeline step; a declared timeline is exhaustive`);
      refusals.push({
        code: "dependency-omitted", step: ownStep,
        message: `node "${node.id}" (step "${ownStep}") reads "${dependency}", which omitting step "${blockedBy}" leaves unread; `
          + `omit step "${ownStep}" too, or include step "${blockedBy}"`,
      });
    }
  }
}

function stoppedNodes({ graph, omitted, manual, specByStep }: PlanningState) {
  const stopped = new Set([...omitted].flatMap(([node, step]) => specByStep.get(step)?.stop === undefined ? [] : [node]));
  for (;;) {
    const before = stopped.size;
    for (const node of graph.nodes) {
      const step = manual.get(node.id);
      if (step === undefined || !node.dependsOn.some(dependency => stopped.has(dependency))) continue;
      manual.delete(node.id);
      omitted.set(node.id, step);
      stopped.add(node.id);
    }
    if (stopped.size === before) break;
  }
  return stopped;
}

export function planStepOmissions(graph: StepOmissionGraphView, requested: readonly StepOmissionEntry[]): StepOmissionPlan {
  const state = planningState(graph);
  for (const entry of RequestedOmissionsSchema.parse(requested)) {
    if (entry.workflow === undefined) classifyEntry(state, entry);
  }
  checkRequiredSteps(state);
  checkDependencies(state);
  const stopped = stoppedNodes(state);
  const { asserted, omitted, manual, refusals } = state;
  return Object.freeze({ asserted, omitted, manual, stopped, refusals: Object.freeze(refusals) });
}

export function stepOmissionPlaceholderFacts(form: StepOmissionForm): JsonObject {
  if (form.format === "i9-signer-result") return JsonFactsSchema.parse(I9ReadSection2Signer.example);
  const placeholder = (field: StepOmissionField): JsonValue => {
    switch (field.kind) {
      case "boolean": return false;
      case "integer": return field.min ?? 0;
      case "text-list": return field.format === "ocr-document-readings" ? [OCR_MANUAL_DOCUMENT_EXAMPLE] : [];
      case "enum": return field.values[0] ?? "";
      case "us-date": return "01/01/2000";
      case "iso-date": return "2000-01-01";
      case "eid": return "10000000";
      case "text": return field.format === "ocr-page-reading" ? OCR_MANUAL_PAGE_EXAMPLE
        : field.format === "crm-document-records" ? CRM_MANUAL_RECORDS_EXAMPLE : "cascade";
    }
  };
  return JsonFactsSchema.parse(Object.fromEntries(
    StepOmissionFormSchema.parse(form).fields.map((field) => [field.key, placeholder(field)]),
  ));
}

export function stepOmissionCascade(graph: StepOmissionGraphView): ReadonlyMap<string, StepOmissionCascadeRow> {
  const result = new Map<string, StepOmissionCascadeRow>();
  const specByStep = new Map(graph.stepOmissions.map((spec) => [spec.step, spec]));
  for (const spec of graph.stepOmissions) {
    const omittedSteps = new Set<string>([spec.step]);
    let blockedBy: string | undefined;
    for (;;) {
      const plan = planStepOmissions(graph, [...omittedSteps].map((step) => {
        const own = specByStep.get(step);
        if (own === undefined) throw new Error(`cascade reached step "${step}", which declares no omission`);
        return { step, facts: stepOmissionPlaceholderFacts(own.form) };
      }));
      const other = plan.refusals.find((refusal) => refusal.code !== "dependency-omitted");
      if (other !== undefined) throw new Error(`cascade for step "${spec.step}" hit ${other.code}: ${other.message}`);
      const selfBlocked = plan.refusals.find((refusal) => omittedSteps.has(refusal.step));
      if (selfBlocked !== undefined) { blockedBy = selfBlocked.step; break; }
      const forced = plan.refusals.map((refusal) => refusal.step);
      const unomittable = forced.find((step) => !specByStep.has(step));
      if (unomittable !== undefined) { blockedBy = unomittable; break; }
      if (forced.length === 0) break;
      for (const step of forced) omittedSteps.add(step);
    }
    omittedSteps.delete(spec.step);
    const forces = Object.freeze([...omittedSteps]);
    result.set(spec.step, blockedBy === undefined ? { state: "omittable", forces } : { state: "blocked", by: blockedBy, forces });
  }
  return result;
}
