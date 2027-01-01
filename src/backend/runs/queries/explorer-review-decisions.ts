import type { ExplorerNodeWire } from "../../../models/dashboard/explorer.js";
import type { ExplorerReviewSpec, ExplorerSpecValue } from "../../../models/dashboard/explorer-review-spec.js";
import { failureCodeFromTaskCode, operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { isUnlistedStorageFailure, operatorFailureLabel } from "../../../models/failures/failure-labels.js";
import type { OperatorFieldDisplay } from "../../../models/workflow/presentation.js";
import type { ExplorerModuleView } from "./explorer.js";
import { both, either, gated, DRY_RUN, DRY, LIVE, type When } from "./explorer-review-gates.js";
import type { ReviewStep } from "./explorer-review-spec.js";

type Spec = ExplorerReviewSpec;
type Step = Spec["steps"][number];
type Block = Step["blocks"][number];
type Decision = Extract<Block, { kind: "decision" }>;
type Outcome = Decision["outcomes"][number];
const STOPS = "The run stops with a failure card.";
type Decisions = { block: Decision; nodeIds: readonly string[] }[];
type Continuing = (value: string, label: string, when?: When) => Outcome;

function declared(step: ReviewStep, decisions: Decisions) {
  const { descriptor, review, known, nodeGate, continueText, index } = step;
  const displayOf = (nodeId: string, fieldPath: string): OperatorFieldDisplay | undefined => descriptor.timeline.flatMap(candidate => candidate.operatorFields ?? [])
    .find(field => field.display !== undefined && field.sources.some(source => source.nodeId === nodeId && source.kind === "output" && source.fieldPath === fieldPath))?.display;
  for (const decision of review?.decisions ?? []) {
    const display = displayOf(decision.reads.nodeId, decision.reads.fieldPath);
    decisions.push({ nodeIds: decision.nodeIds, block: { kind: "decision", id: decision.id, label: decision.label, initial: decision.initial,
      ...gated(both(known, decision.when, nodeGate(decision.reads.nodeId))), outcomes: decision.outcomes.map(outcome => {
        const label = outcome.label ?? display?.cases.find(entry => String(entry.value) === outcome.value)?.text;
        if (label === undefined) throw new Error(`workflow ${descriptor.id} review decision ${decision.id} outcome ${outcome.value} has no label`);
        return { value: outcome.value, label, then: outcome.then ?? continueText(index), stops: outcome.stops === true, ...gated(outcome.when) };
      }).concat(decision.cancellation === undefined ? [] : [{ value: "cancelled", label: decision.cancellation.label,
        then: decision.cancellation.then, stops: true }]) } });
  }
}

function nodeDecision(step: ReviewStep, node: ExplorerNodeWire, decisions: Decisions, continuing: Continuing) {
  const { descriptor, review, modules, known, nodeGate, blocks } = step;
  const { shape } = node;
  const child = shape.kind === "child-run" ? modules.find(candidate => candidate.descriptor.id === shape.targetWorkflowId) : undefined;
  const start = review?.starts?.find(start => start.nodeId === node.id);
  const point = (initial: ExplorerSpecValue, outcomes: Outcome[]) => decisions.push({ nodeIds: [node.id],
    block: { kind: "decision", id: node.id, label: review?.branches?.find(branch => branch.nodeId === node.id)?.label
      ?? (child === undefined ? node.label : `${child.descriptor.label} result`),
      initial, ...gated(both(known, nodeGate(node.id), start?.when)), outcomes } });
  if (shape.kind === "child-run") {
    if (child === undefined) throw new Error(`workflow ${descriptor.id} delegates to ${shape.targetWorkflowId}, which is absent from the catalog`);
    blocks.push({ kind: "starts", workflowId: child.descriptor.id, title: child.descriptor.label,
      each: start?.each ?? (shape.cardinality === "many" ? "Each item" : "This run"), ...gated(both(known, nodeGate(node.id), start?.when)) });
  }
  chooseOutcome({ step, node, decisions, child }, point, continuing);
}

type NodeChoice = { step: ReviewStep; node: ExplorerNodeWire; decisions: Decisions; child: ExplorerModuleView | undefined };
type Point = (initial: ExplorerSpecValue, outcomes: Outcome[]) => void;

function chooseOutcome({ step, node, decisions, child }: NodeChoice, point: Point, continuing: Continuing) {
  const { descriptor, review } = step;
  const { shape } = node;
  if (shape.kind === "branch") {
    point(review?.branches?.find(branch => branch.nodeId === node.id)?.initial ?? shape.cases[0]?.name ?? "", shape.cases.map(branch => {
      const label = review?.branchLabels.find(candidate => candidate.nodeId === node.id && candidate.outcome === branch.name)?.label;
      if (label === undefined) throw new Error(`workflow ${descriptor.id} review branch ${node.id}/${branch.name} has no label`);
      return continuing(branch.name, label);
    }));
  } else if (shape.kind === "gate" && shape.resolvedBy === "operator") {
    if (!decisions.some(decision => decision.nodeIds.includes(node.id))) {
      point("waits", [{ value: "waits", label: "Waits for you", then: "Waits for you to resolve it in Logs, then continues.", stops: false },
        { value: "cancelled", label: "Cancel run", then: "Cancels this run before the next step.", stops: true }]);
    }
  } else if ("leaseScope" in shape) {
    transactionOutcome(step, node, point, continuing);
  } else if (shape.kind === "child-run" && shape.await === "terminal" && child !== undefined) {
    childOutcome(shape, child.descriptor.label, point, continuing);
  }
}

function dryTransactionOutcome(): Outcome {
  return { value: DRY_RUN, label: "Dry run", then: "Prepares the change without saving it, then continues.", stops: false, ...gated(DRY) };
}

function transactionOutcome(step: ReviewStep, node: ExplorerNodeWire, point: Point, continuing: Continuing) {
  const preview = step.previewsOnDryRun(node);
  const hold = step.review?.transactionHolds?.find(candidate => candidate.nodeId === node.id);
  if (hold !== undefined) {
    if (!preview) throw new Error("Explorer transaction hold requires a dry-run preview");
    point({ by: DRY_RUN, values: { false: hold.failureCode }, otherwise: DRY_RUN }, [dryTransactionOutcome()]);
    return;
  }
  const live = preview ? LIVE : undefined;
  point(live === undefined ? "saved" : { by: DRY_RUN, values: { true: DRY_RUN }, otherwise: "saved" }, [continuing("saved", "Saved", live),
    { value: "already-present", label: "Already present", then: "Uses the verified existing change without saving it again, then continues.", stops: false },
    { value: "unconfirmed", label: "Save unconfirmed", then: "Parks the write for your review in Logs and does not retry it.", stops: true, ...gated(live) },
    ...(live === undefined ? [] : [dryTransactionOutcome()])]);
}

function childOutcome(shape: Extract<ExplorerNodeWire["shape"], { kind: "child-run" }>, name: string, point: Point, continuing: Continuing) {
  const [finished, failed] = shape.cardinality === "many" ? [`${name}: all finished`, `${name}: some failed`] : [`${name} finished`, `${name} failed`];
  point("succeeded", [continuing("succeeded", finished), shape.onChildFailed === "fail-parent"
    ? { value: "child-failed", label: failed, then: STOPS, stops: true }
    : { value: "child-failed", label: failed, then: shape.onChildFailed === "allow-partial"
      ? "Retains completed and failed results for review, then continues." : "Holds this run for your review in Logs.", stops: shape.onChildFailed === "block-parent" }]);
}

function addFailures(step: ReviewStep, node: ExplorerNodeWire, owner: Decision, failureSentences: Map<Outcome, string>) {
  const { known, descriptor, nodeGate, previewsOnDryRun } = step;
  if (node.shape.kind === "task" && node.shape.dryRun === "stop-before-publish" && known.has(DRY_RUN) && !owner.outcomes.some(outcome => outcome.value === DRY_RUN)) {
    owner.outcomes.push({ value: DRY_RUN, label: "Dry run", then: "Prepares the output without publishing it, then continues.", stops: false, ...gated(DRY) });
    if (typeof owner.initial === "string") owner.initial = { by: DRY_RUN, values: { true: DRY_RUN }, otherwise: owner.initial };
  }
  for (const task of node.tasks) for (const code of task.errorCodes) {
    const catalogCode = failureCodeFromTaskCode(code);
    if (isUnlistedStorageFailure(catalogCode)) continue;
    const label = operatorFailureLabel(catalogCode);
    if (label === undefined) throw new Error(`workflow ${descriptor.id} failure ${code} has no short operator label`);
    const sentence = operatorFailureSentence(catalogCode);

    const when = both(known, nodeGate(node.id), task.arm === "commit" && previewsOnDryRun(node) ? LIVE : undefined);
    const existing = owner.outcomes.findIndex(outcome => outcome.value === code);
    const previous = owner.outcomes[existing];
    const outcome: Outcome = { value: code, label, then: `${sentence} ${STOPS}`, stops: true,
      ...gated(previous === undefined ? when : either(known, [previous.when, when])) };
    if (previous === undefined) owner.outcomes.push(outcome); else owner.outcomes[existing] = outcome;
    failureSentences.set(outcome, sentence);
  }
}

function applyOverrides(step: ReviewStep, owners: Map<string, Decision[]>, failureSentences: Map<Outcome, string>) {
  const { review, descriptor } = step;
  for (const override of review?.outcomes ?? []) {
    const outcomes = owners.get(override.nodeId)?.flatMap(owner => owner.outcomes.filter(outcome => outcome.value === override.value)) ?? [];
    if (outcomes.length === 0) throw new Error(`workflow ${descriptor.id} review overrides unknown outcome ${override.nodeId}/${override.value}`);
    for (const outcome of outcomes) {
      const sentence = failureSentences.get(outcome);
      outcome.then = sentence === undefined ? override.then : `${sentence} ${override.then}`;
      if (override.stops !== undefined) outcome.stops = override.stops;
    }
  }
}

export function reviewDecisions(step: ReviewStep) {
  const { group, nodeWire, blocks, known, continueText, index } = step;
  const decisions: Decisions = [];
  const continuing = (value: string, label: string, when?: When): Outcome => ({ value, label, then: continueText(index), stops: false, ...gated(when) });
  declared(step, decisions);
  for (const member of group.nodes) nodeDecision(step, nodeWire(member.id), decisions, continuing);
  const generic: Decision = { kind: "decision", id: `${group.key}-result`, label: "Step result", initial: "succeeded", outcomes: [continuing("succeeded", "Finishes")] };
  const owners = new Map<string, Decision[]>();

  const failureSentences = new Map<Outcome, string>();
  for (const member of group.nodes) {
    const node = nodeWire(member.id);
    const authored = decisions.filter(candidate => candidate.nodeIds.includes(node.id)).map(candidate => candidate.block);
    const applicable = authored.length === 0 ? [generic] : authored;
    owners.set(node.id, applicable);
    for (const owner of applicable) addFailures(step, node, owner, failureSentences);
  }
  applyOverrides(step, owners, failureSentences);
  if (generic.outcomes.length > 1) decisions.push({ nodeIds: [], block: generic });
  for (const { block } of decisions) {
    blocks.push(block);
    known.set(block.id, block.outcomes.map(outcome => outcome.value));
  }
}
