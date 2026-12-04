import { assertSchemaOffersCollectionPath, contractCollectionFieldOptions } from "../models/validation/contract-boundary.js";
import { WorkflowStepReviewSchema } from "../models/workflow/review-spec.js";
import type { AnyWorkflowDefinition, WorkflowTimelineTuple } from "./workflow-definition.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "./workflow.js";

export function assertCompiledWorkflowReview(
  descriptor: AnyWorkflowDescriptor,
  definition: Pick<AnyWorkflowDefinition, "id" | "input">,
  steps: readonly WorkflowTimelineTuple[],
): void {
  for (const [group] of steps) {
    if (group.review === undefined) continue;
    const review = WorkflowStepReviewSchema.parse(group.review);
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
    assertUnique(review.pages.map(page => page.id), "page id");
    assertUnique(review.pages.flatMap(page => page.fields.map(field => field.id)), "field id");
    for (const page of review.pages) {
      page.nodeIds.forEach(assertOwnNode);
      assertUnique(page.lines.map(line => line.id), "line id");
      for (const line of page.lines) for (const nodeId of line.nodeIds) {
        assertOwnNode(nodeId);
        if (!page.nodeIds.includes(nodeId)) throw new Error(`workflow ${definition.id} review line ${line.id} is outside page ${page.id}`);
      }
      for (const field of page.fields) {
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
        assertRead(field.source.read);
        field.source.chain.forEach(link => assertRead(link.read));
      }
    }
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
    assertUnique((review.outcomes ?? []).map(outcome => `${outcome.nodeId}/${outcome.value}`), "review outcome");
    for (const outcome of review.outcomes ?? []) assertOwnNode(outcome.nodeId);
    for (const source of review.optionsFrom ?? []) for (const field of source.fields) {
      assertSchemaOffersCollectionPath(definition.input, field, `workflow ${definition.id} inherited review option`);
    }
    const decisions = review.decisions ?? [];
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
    assertUnique((review.starts ?? []).map(start => start.nodeId), "started workflow");
    for (const start of review.starts ?? []) {
      assertOwnNode(start.nodeId);
      if (ownNodes.find(node => node.id === start.nodeId)?.kind !== "child-run") {
        throw new Error(`workflow ${definition.id} review starts requires a child-run source ${start.nodeId}`);
      }
    }
    assertUnique(decisions.map(decision => decision.id), "decision id");
    for (const decision of decisions) {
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
      const initials = typeof decision.initial === "string" ? [decision.initial] : [...Object.values(decision.initial.values), decision.initial.otherwise];
      const defaultInitial = typeof decision.initial === "string" ? decision.initial : decision.initial.otherwise;
      for (const initial of initials) {
        // An earlier choice may force a declared task failure; the ordinary default must continue.
        const forcedFailure = initial !== defaultInitial && ownNodes.some(candidate => decision.nodeIds.includes(candidate.id)
          && candidate.kind === "task" && candidate.uses.errorCodes.some(code => code === initial));
        if (!forcedFailure && !decision.outcomes.some(outcome => outcome.value === initial && outcome.stops !== true)) {
          throw new Error(`${owner} starts at ${initial}, which is not one of its continuing outcomes`);
        }
      }
    }
  }
}
