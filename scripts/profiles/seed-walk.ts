import { REFERENCE_CHECK_ID, referenceComparisonForGate, referenceReviewId } from "../../src/models/processing/workbooks/reference-identity.js";
import { evaluateNodeCondition } from "../../src/models/workflow/node-condition.js";
import type { JsonObject, JsonValue } from "../../src/rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, workflowProjections, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";

type RuntimeNode = ReturnType<typeof descriptorRuntimeNodes>[number];
type SeedSettlement = "run" | "skip" | "unselected" | "empty-join" | "join" | "preview" | "omit" | "wait";
type SeedPath = Readonly<{ input: JsonValue; dryRun: boolean; waiting: boolean }>;

const selectedCases: ReadonlyMap<string, string> = new Map([["onboarding", "existing"], ["oath-signature", "ready"]]);

const conditionOutputs: ReadonlyMap<string, JsonObject> = new Map<string, JsonObject>([
  ["person-lookup", { "search-identity": { shouldCheckCrm: true }, "active-status": { datesEid: null },
    "crm-identity": { crmRecord: { name: "Synthetic" }, unselectedCrmRecords: null, recoveryEid: null } }],
  ["separations", { document: { employee: { eid: { state: "present" } } }, comparison: { approvalRequired: false } }],
  ["onboarding", { "other-hires": { review: "not-needed" } }],
  ["i9-check-start", { "read-reference-conflicts": { needsChoice: false } }],
]);

const reviewedSteps: ReadonlyMap<string, string> = new Map([
  ["person-lookup", "search-identity"], ["separations", "document"], ["onboarding", "crm-source"],
  ["work-study", "paypath-position"], ["oath-signature", "signature-profile"],
]);

const previewedDelegations: ReadonlyMap<string, string> = new Map([["oath-upload", "members"], ["emergency-contact", "members"]]);

export function seedWaitGate(workflowId: string): string | undefined {
  const step = reviewedSteps.get(workflowId);
  return step === undefined ? undefined : referenceReviewId(step);
}

export function previewsSaves(workflow: AnyWorkflowDescriptor): boolean {
  return descriptorRuntimeNodes(workflow).some(node => node.kind === "transaction" || node.kind === "child-run" || node.kind === "task" && node.dryRun !== undefined);
}

export function browserSystem(workflow: AnyWorkflowDescriptor, nodeId: string | undefined): string | undefined {
  const node = descriptorRuntimeNodes(workflow).find(candidate => candidate.id === nodeId);
  if (node?.kind !== "task") return undefined;
  return workflowProjections(workflow).systems.find(system => node.uses.id.startsWith(`${system}/`));
}

export function dryRunReachesBrowser(workflow: AnyWorkflowDescriptor): boolean {
  const unavailable = new Set<string>();
  for (const node of descriptorRuntimeNodes(workflow)) {
    if (previewedDelegations.get(workflow.id) === node.id || node.dependsOn.some(id => unavailable.has(id))) unavailable.add(node.id);
    else if (browserSystem(workflow, node.id) !== undefined) return true;
  }
  return false;
}

function unselectedNodes(workflow: string, nodes: readonly RuntimeNode[]) {
  const unselected = new Set<string>();
  for (const node of nodes) {
    if (node.dependsOn.some(id => unselected.has(id))) unselected.add(node.id);
    if (node.kind !== "branch") continue;
    const selected = selectedCases.get(workflow);
    if (selected === undefined || !Object.hasOwn(node.cases, selected)) throw new Error(`seed-copy-branch-case-missing: ${workflow}/${node.id}`);
    for (const id of Object.entries(node.cases).flatMap(([name, targets]) => name === selected ? [] : targets)) unselected.add(id);
  }
  return unselected;
}

function conditionScope(workflow: string, { input, waiting }: SeedPath) {
  const outputs = conditionOutputs.get(workflow) ?? {};
  if (!waiting) return { input, outputs, references: [] };
  const comparison = referenceComparisonForGate(seedWaitGate(workflow) ?? "");
  if (comparison === undefined) throw new Error(`seed-copy-wait-gate-missing: ${workflow}`);
  return { input, outputs: { ...outputs, [comparison]: { review: true } }, references: [REFERENCE_CHECK_ID] };
}

function conditionHolds(node: RuntimeNode, scope: ReturnType<typeof conditionScope>): boolean {
  if (node.kind !== "task" && (node.kind !== "gate" || node.resolvedBy !== "operator")) return true;
  return node.when === undefined || evaluateNodeCondition(node.when, scope);
}

function dryRunSettlement(node: RuntimeNode, unsaved: ReadonlySet<string>): SeedSettlement | undefined {
  const needsSave = node.dependsOn.some(id => unsaved.has(id));
  if (node.kind === "transaction") return needsSave && node.previewBind === undefined ? "omit" : "preview";
  return needsSave ? "omit" : undefined;
}

function executedSettlement(workflow: string, node: RuntimeNode, { dryRun, waiting }: SeedPath): SeedSettlement {
  if (node.kind === "gate") {
    if (waiting && node.id === seedWaitGate(workflow)) return "wait";
    throw new Error(`seed-copy-gate-unanswered: ${workflow}/${node.id}`);
  }
  if (node.kind === "child-run") {
    if (node.join === "none" || dryRun && previewedDelegations.get(workflow) === node.id) return "omit";
    return workflow === "onboarding" && node.id === "i9-lookup-child" ? "empty-join" : "join";
  }
  return dryRun && node.kind === "task" && node.dryRun !== undefined ? "omit" : "run";
}

export function seedSettlements(workflow: AnyWorkflowDescriptor, path: SeedPath): ReadonlyMap<string, SeedSettlement> {
  const nodes = descriptorRuntimeNodes(workflow);
  const settlements = new Map<string, SeedSettlement>();
  const unselected = unselectedNodes(workflow.id, nodes);
  const scope = conditionScope(workflow.id, path);
  const unsaved = new Set<string>();
  for (const node of nodes) {
    if (unselected.has(node.id)) {
      settlements.set(node.id, "unselected");
      continue;
    }
    const preview = path.dryRun ? dryRunSettlement(node, unsaved) : undefined;
    const settlement = preview ?? (conditionHolds(node, scope) ? executedSettlement(workflow.id, node, path) : "skip");
    settlements.set(node.id, settlement);
    if (settlement === "wait") return settlements;
    if (settlement === "preview" || path.dryRun && settlement === "omit") unsaved.add(node.id);
  }
  if (path.waiting) throw new Error(`seed-copy-wait-unreachable: ${workflow.id}`);
  return settlements;
}
