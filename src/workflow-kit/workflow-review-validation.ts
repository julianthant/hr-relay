import { assertSchemaOffersCollectionPath, contractCollectionFieldOptions } from "../models/validation/contract-boundary.js";
import { WorkflowStepReviewSchema } from "../models/workflow/review-spec.js";
import type { AnyWorkflowDefinition } from "./workflow-definition.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "./workflow.js";

type Definition = Pick<AnyWorkflowDefinition, "id" | "input" | "steps">;
type Group = Definition["steps"][number][0];
type Review = ReturnType<typeof WorkflowStepReviewSchema.parse>;
type ReviewPage = Review["pages"][number];
type ReviewContext = ReturnType<typeof reviewContext>;

export function assertCompiledWorkflowReview(descriptor: AnyWorkflowDescriptor, definition: Definition): void {
  for (const [group] of definition.steps) {
    if (group.review === undefined) continue;
    const review = WorkflowStepReviewSchema.parse(group.review);
    const context = reviewContext(descriptor, definition, group);
    assertPages(context, review);
    assertBranches(context, review);
    assertOptions(context, review);
    assertControls(context, review);
    assertTransactionHolds(context, review);
  }
}

function reviewContext(descriptor: AnyWorkflowDescriptor, definition: Definition, group: Group) {
  const { steps } = definition;
  const members = descriptor.timeline.find(candidate => candidate.key === group.key);
  if (members === undefined) throw new Error(`workflow ${definition.id} review names unknown step ${group.key}`);
  const ownIds = new Set(members.nodes.map(node => String(node.id)));
  const ownNodes = descriptorRuntimeNodes(descriptor).filter(node => ownIds.has(String(node.id)));
  const assertOwnNode = (nodeId: string): void => {
    if (!ownIds.has(nodeId)) throw new Error(`workflow ${definition.id} review step ${group.key} names unknown or outside node ${nodeId}`);
  };
  const assertUnique = (values: readonly string[], subject: string): void => {
    if (new Set(values).size !== values.length) throw new Error(`workflow ${definition.id} review step ${group.key} repeats ${subject}`);
  };
  const assertRead = (read: { stepKey: string; page: string; field: string } | undefined): void => {
    if (read === undefined) return;
    const target = steps.find(([candidate]) => candidate.key === read.stepKey)?.[0];
    if (target === undefined) throw new Error(`workflow ${definition.id} review source names unknown step ${read.stepKey}`);
    const pages = target.review?.pages.filter(page => page.title === read.page) ?? [];
    const [page] = pages;
    if (pages.length !== 1 || page === undefined) throw new Error(`workflow ${definition.id} review source names unknown or ambiguous page ${read.stepKey}/${read.page}`);
    if (page.fields.filter(field => ("operatorField" in field ? field.operatorField : field.label) === read.field).length !== 1) {
      throw new Error(`workflow ${definition.id} review source names unknown or ambiguous field ${read.stepKey}/${read.page}/${read.field}`);
    }
  };
  return { definition, group, ownNodes, assertOwnNode, assertUnique, assertRead };
}

function assertPages(context: ReviewContext, review: Review): void {
  const { assertOwnNode, assertUnique, assertRead } = context;
  assertUnique(review.pages.map(page => page.id), "page id");
  assertUnique(review.pages.flatMap(page => page.fields.map(field => field.id)), "field id");
  for (const page of review.pages) {
    page.nodeIds.forEach(assertOwnNode);
    assertUnique(page.lines.map(line => line.id), "line id");
    assertLines(context, page);
    for (const field of page.fields) {
      assertField(context, page, field);
      assertRead(field.source.read);
      field.source.chain.forEach(link => assertRead(link.read));
    }
  }
}

function assertField(context: ReviewContext, page: ReviewPage, field: ReviewPage["fields"][number]): void {
  const { definition, group, assertOwnNode, ownNodes } = context;
  if ("operatorField" in field) {
    const matches = (group.operatorFields ?? []).filter(candidate => candidate.label === field.operatorField);
    const [operatorField] = matches;
    if (matches.length !== 1 || operatorField === undefined || operatorField.visibility === "logs") {
      throw new Error(`workflow ${definition.id} review field ${field.id} requires one visible operator field ${field.operatorField}`);
    }
    if (operatorField.sources.some(source => !page.nodeIds.some(nodeId => nodeId === source.nodeId))) {
      throw new Error(`workflow ${definition.id} review field ${field.id} reads outside page ${page.id}`);
    }
  } else if ("inputField" in field) {
    assertSchemaOffersCollectionPath(definition.input, field.inputField, `workflow ${definition.id} review input field ${field.id}`);
  } else if ("taskFields" in field) {
    for (const reference of field.taskFields) {
      assertOwnNode(reference.nodeId);
      if (!page.nodeIds.some(id => id === reference.nodeId)) throw new Error(`workflow ${definition.id} review field ${field.id} reads outside page ${page.id}`);
      const node = ownNodes.find(candidate => candidate.id === reference.nodeId);
      if (node?.kind !== "task") throw new Error(`workflow ${definition.id} review field ${field.id} requires a task source ${reference.nodeId}`);
      assertSchemaOffersCollectionPath(node.uses[reference.kind], reference.fieldPath, `workflow ${definition.id} review task field ${field.id}`);
    }
  } else {
    assertTransactionField(context, page, field);
  }
}

function assertTransactionField(
  { definition, assertOwnNode, ownNodes }: ReviewContext, page: ReviewPage,
  field: Extract<ReviewPage["fields"][number], { transactionFields: unknown } | { constant: unknown }>,
): void {
  const transactionSource = (nodeId: string) => {
    assertOwnNode(nodeId);
    if (!page.nodeIds.some(id => id === nodeId)) throw new Error(`workflow ${definition.id} review field ${field.id} reads outside page ${page.id}`);
    const node = ownNodes.find(node => node.id === nodeId);
    if (node?.kind !== "transaction") throw new Error(`workflow ${definition.id} review field ${field.id} requires a transaction source ${nodeId}`);
    return node;
  };
  if ("transactionFields" in field) {
    for (const reference of field.transactionFields) assertSchemaOffersCollectionPath(transactionSource(reference.nodeId).prepare.uses[reference.kind], reference.fieldPath,
      `workflow ${definition.id} review transaction field ${field.id}`);
  } else {
    field.constant.nodeIds.forEach(transactionSource);
  }
}

function assertBranches(context: ReviewContext, review: Review): void {
  const { definition, assertUnique, assertOwnNode, ownNodes } = context;
  assertUnique(review.branchLabels.map(label => `${label.nodeId}/${label.outcome}`), "branch outcome");
  for (const label of review.branchLabels) {
    assertOwnNode(label.nodeId);
    const node = ownNodes.find(candidate => candidate.id === label.nodeId);
    if (node?.kind !== "branch" || !Object.hasOwn(node.cases, label.outcome)) {
      throw new Error(`workflow ${definition.id} review names unknown branch outcome ${label.nodeId}/${label.outcome}`);
    }
  }
  for (const node of ownNodes) {
    if (node.kind !== "branch") continue;
    for (const outcome of Object.keys(node.cases)) {
      if (!review.branchLabels.some(label => label.nodeId === node.id && label.outcome === outcome)) {
        throw new Error(`workflow ${definition.id} review omits branch outcome ${node.id}/${outcome}`);
      }
    }
  }
}

function assertOptions(context: ReviewContext, review: Review): void {
  const { definition, assertUnique, assertOwnNode, ownNodes } = context;
  assertUnique((review.branches ?? []).map(branch => branch.nodeId), "review branch");
  for (const branch of review.branches ?? []) {
    assertOwnNode(branch.nodeId);
    const node = ownNodes.find(node => node.id === branch.nodeId);
    if (node?.kind !== "branch") throw new Error(`workflow ${definition.id} review branch requires a branch source ${branch.nodeId}`);
    const initials = typeof branch.initial === "string" ? [branch.initial] : [...Object.values(branch.initial.values), branch.initial.otherwise];
    for (const initial of initials) if (!Object.hasOwn(node.cases, initial)) {
      throw new Error(`workflow ${definition.id} review branch ${branch.nodeId} starts at unknown outcome ${initial}`);
    }
  }
  assertOutcomes(context, review);
}

function assertControls(context: ReviewContext, review: Review): void {
  const { definition, assertUnique, assertOwnNode, ownNodes } = context;
  const decisions = review.decisions ?? [];
  assertPicks(context, review);
  assertUnique((review.starts ?? []).map(start => start.nodeId), "started workflow");
  for (const start of review.starts ?? []) {
    assertOwnNode(start.nodeId);
    if (ownNodes.find(node => node.id === start.nodeId)?.kind !== "child-run") {
      throw new Error(`workflow ${definition.id} review starts requires a child-run source ${start.nodeId}`);
    }
  }
  assertUnique(decisions.map(decision => decision.id), "decision id");
  for (const decision of decisions) {
    assertDecision(context, decision);
  }
}

type Decision = NonNullable<Review["decisions"]>[number];

function assertDecision({ definition, assertOwnNode, ownNodes, assertUnique }: ReviewContext, decision: Decision): void {
  const owner = `workflow ${definition.id} review decision ${decision.id}`;
  [decision.reads.nodeId, ...decision.nodeIds].forEach(assertOwnNode);
  const node = ownNodes.find(candidate => candidate.id === decision.reads.nodeId);
  if (node?.kind !== "task" && !(node?.kind === "gate" && node.resolvedBy === "operator")) {
    throw new Error(`${owner} requires a task or operator gate source ${decision.reads.nodeId}`);
  }
  if (decision.cancellation !== undefined && node.kind !== "gate") throw new Error(`${owner} cancellation requires an operator gate`);
  const values = contractCollectionFieldOptions(node.kind === "task" ? node.uses.output : node.result, decision.reads.fieldPath, owner);
  if (values === undefined) throw new Error(`${owner} reads ${decision.reads.fieldPath}, which holds no closed set of values`);
  assertUnique(decision.outcomes.map(outcome => outcome.value), `decision ${decision.id} outcome`);
  for (const outcome of decision.outcomes) {
    if (!values.includes(outcome.value)) throw new Error(`${owner} names ${outcome.value}, which ${decision.reads.fieldPath} never holds`);
    if (outcome.stops === true && outcome.then === undefined) throw new Error(`${owner} stops at ${outcome.value} without saying what the run does`);
  }
  assertInitials(ownNodes, decision, owner);
}

function assertInitials(ownNodes: ReviewContext["ownNodes"], decision: Decision, owner: string): void {
  const initials = typeof decision.initial === "string" ? [decision.initial] : [...Object.values(decision.initial.values), decision.initial.otherwise];
  const defaultInitial = typeof decision.initial === "string" ? decision.initial : decision.initial.otherwise;
  for (const initial of initials) {
    const forcedFailure = initial !== defaultInitial && ownNodes.some(candidate => decision.nodeIds.includes(candidate.id)
      && candidate.kind === "task" && candidate.uses.errorCodes.some(code => code === initial));
    if (!forcedFailure && !decision.outcomes.some(outcome => outcome.value === initial && outcome.stops !== true)) {
      throw new Error(`${owner} starts at ${initial}, which is not one of its continuing outcomes`);
    }
  }
}

function assertLines({ definition, assertOwnNode }: ReviewContext, page: ReviewPage): void {
  for (const line of page.lines) for (const nodeId of line.nodeIds) {
    assertOwnNode(nodeId);
    if (!page.nodeIds.includes(nodeId)) throw new Error(`workflow ${definition.id} review line ${line.id} is outside page ${page.id}`);
  }
}

function assertOutcomes({ assertUnique, assertOwnNode, definition }: ReviewContext, review: Review): void {
  assertUnique((review.outcomes ?? []).map(outcome => `${outcome.nodeId}/${outcome.value}`), "review outcome");
  for (const outcome of review.outcomes ?? []) assertOwnNode(outcome.nodeId);
  for (const source of review.optionsFrom ?? []) for (const field of source.fields) {
    assertSchemaOffersCollectionPath(definition.input, field, `workflow ${definition.id} inherited review option`);
  }
}

function assertTransactionHolds({ definition, ownNodes, assertUnique }: ReviewContext, review: Review): void {
  const holds = review.transactionHolds ?? [];
  assertUnique(holds.map(hold => hold.nodeId), "held transaction");
  for (const { nodeId, failureCode } of holds) {
    const node = ownNodes.find(candidate => candidate.id === nodeId);
    if (node?.kind !== "transaction" || node.dryRun !== "stop-after-prepare" || !node.prepare.uses.errorCodes.some(code => code === failureCode)) {
      throw new Error(`workflow ${definition.id} review hold for ${nodeId} requires a dry-run preview and a declared prepare failure: ${failureCode}`);
    }
  }
}

function assertPicks({ assertUnique, assertOwnNode, definition, ownNodes }: ReviewContext, review: Review): void {
  assertUnique((review.picks ?? []).map(pick => pick.nodeId), "review pick");
  for (const pick of review.picks ?? []) {
    assertOwnNode(pick.nodeId);
    const node = ownNodes.find(node => node.id === pick.nodeId);
    if (node?.kind !== "task" && !(node?.kind === "gate" && node.resolvedBy === "operator")) {
      throw new Error(`workflow ${definition.id} review pick requires a task or operator gate source ${pick.nodeId}`);
    }
    if (pick.rows.some(row => row.cells.length !== pick.columns.length)) {
      throw new Error(`workflow ${definition.id} review pick ${pick.nodeId} row width differs from its columns`);
    }
  }
}
