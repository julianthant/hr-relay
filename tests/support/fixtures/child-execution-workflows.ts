import { EidSchema, StableRecordIdSchema } from "../../../src/rules/identity/ids.js";
import type { ChildVisibility } from "../../../src/models/workflow/delegation-policy.js";
import { z } from "zod";
import { compileWorkflow, composeWorkflowModule, defineWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { Plan1Input, Plan1CanonicalInput, Plan1Output, plan1Contract, plan1Leaf, plan1Stores, plan1ExpiringLeaf, plan1ExpiringStores, plan1ExpiringContract } from "./plan1-operation-workflows.js";

const ids = ["fixture-child-runtime-nested", "fixture-child-runtime-root"];
const common = { version: 1, label: "Synthetic child execution", icon: "Search" as const, category: "operations" as const,
  input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid" as const, surface: { shape: "single" as const },
  enqueue: "reject-active" as const, actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: (input: { emplId: string }) => input.emplId }, presentation: { title: () => "Synthetic child execution" },
  scenarios: ["fixture-plan1/happy"] as const, role: defineWorkflowRole({ kind: "standalone" }) };
const policy = { onChildFailed: "fail-parent" as const, cascadeCancel: "cascade" as const,
  afterChildRetry: "resume-parent" as const, visibility: "inline" as const };
const leaf = { id: plan1Leaf.descriptor.id, input: Plan1Input, result: Plan1Output };
export const childExecutionNested = compileWorkflow(defineWorkflow({ ...common, id: ids[0], code: "fcn",
  steps: ({ delegate, result }) => {
    const nested = delegate({ id: "nested", target: leaf, edgeId: "nested", cardinality: "one", await: "terminal", join: "one", policy }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "nested", label: "Nested" }, [nested]]], result: result(Plan1Output, [nested], ({ outputs }) => {
      if (outputs.nested.state !== "done") throw new Error("child-not-done");
      return outputs.nested.output;
    }) };
  } }));
export const childExecutionRoot = compileWorkflow(defineWorkflow({ ...common, id: ids[1], code: "fcr",
  steps: ({ delegate, result }) => {
    const left = delegate({ id: "left", target: { id: childExecutionNested.descriptor.id, input: Plan1Input, result: Plan1Output },
      edgeId: "left", cardinality: "one", await: "terminal", join: "one", policy }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const right = delegate({ id: "right", target: leaf, edgeId: "right", cardinality: "one", await: "terminal", join: "one", policy }, [left],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "left", label: "Left" }, [left]], [{ key: "right", label: "Right" }, [right]]],
      result: result(Plan1Output, [left, right], ({ outputs }) => {
        if (outputs.left.state !== "done" || outputs.right.state !== "done") throw new Error("child-not-done");
        return { eid: outputs.left.output.eid, disposition: `${outputs.left.output.disposition}/${outputs.right.output.disposition}`,
          providerState: outputs.right.output.providerState };
      }) };
  } }));
export const childExecutionModules = [plan1Leaf, childExecutionNested, childExecutionRoot]
  .map(compiled => composeWorkflowModule(compiled, plan1Stores.stores));
export const childExecutionStores = plan1Stores;

export const childExecutionParallelRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-runtime-parallel", code: "fcp",
  steps: ({ delegate, parallel, result }) => {
    const left = delegate({ id: "left", target: { id: childExecutionNested.descriptor.id, input: Plan1Input, result: Plan1Output },
      edgeId: "left", cardinality: "one", await: "terminal", join: "one", policy }, [],
      { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800001") }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const right = delegate({ id: "right", target: leaf, edgeId: "right", cardinality: "one", await: "terminal", join: "one",
      policy: { ...policy, cascadeCancel: "independent" } }, [],
      { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800002"), mode: "ok" as const }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const lookups = parallel({ id: "lookups", join: "all", failure: "fail-fast" }, [
      { id: "left", leaves: [left] }, { id: "right", leaves: [right] },
    ]);
    return { steps: [[{ key: "lookups", label: "Lookups" }, [lookups]]], result: result(Plan1Input, [], ({ input }) => input) };
  } }));
export const childExecutionParallelModules = [composeWorkflowModule(plan1Leaf, plan1Stores.stores),
  composeWorkflowModule(childExecutionNested, plan1Stores.stores), composeWorkflowModule(childExecutionParallelRoot, plan1Stores.stores)];

export const childContinuationRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-continuation", code: "fcc",
  steps: ({ delegate, result }) => {
    const children = delegate({ id: "members", target: leaf, edgeId: "members", cardinality: "many", await: "terminal", join: "all", policy }, [], {
      bind: ({ input }) => [
        { ...input, emplId: EidSchema.parse("10800001"), mode: "ok" as const },
        { ...input, emplId: EidSchema.parse("10800002"), mode: "fail" as const },
      ], deriveChildItemId: (_input, identity) => identity.canonicalItemId,
    });
    return { steps: [[{ key: "members", label: "Members" }, [children]]], result: result(Plan1Input, [], ({ input }) => input) };
  } }));
export const childContinuationModules = [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(childContinuationRoot, plan1Stores.stores)];

export function childUnawaitedModules(cascadeCancel: "cascade" | "independent") {
  const compiled = compileWorkflow(defineWorkflow({ ...common, id: `fixture-child-unawaited-${cascadeCancel}`, code: "fcu",
    steps: ({ delegate, result }) => {
      const child = delegate({ id: "child", target: leaf, edgeId: "child", cardinality: "one", await: "none", join: "none",
        policy: { ...policy, cascadeCancel } }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
    } }));
  return { root: compiled, modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(compiled, plan1Stores.stores)] };
}

export function childPolicyModules(cascadeCancel: "cascade" | "independent", visibility: ChildVisibility = "inline",
  mapInput: (input: z.output<typeof Plan1Input>) => z.input<typeof Plan1Input> = input => input) {
  const id = `fixture-child-policy-${cascadeCancel}`;
  const compiled = compileWorkflow(defineWorkflow({ ...common, id, code: "fcp",
    steps: ({ delegate, result }) => {
      const child = delegate({ id: "child", target: leaf, edgeId: "child", cardinality: "one", await: "terminal", join: "one",
        policy: { ...policy, cascadeCancel, visibility } }, [],
        { bind: ({ input }) => mapInput(input), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Output, [child], ({ outputs }) => {
        if (outputs.child.state !== "done") throw new Error("child-not-done");
        return outputs.child.output;
      }) };
    } }));
  return { root: compiled, modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(compiled, plan1Stores.stores)] };
}

export const childMixedPolicyRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-mixed-policy", code: "fcm",
  steps: ({ delegate, result }) => {
    const children = (["cascade", "independent"] as const).map(cascadeCancel => delegate({ id: cascadeCancel,
      target: leaf, edgeId: cascadeCancel, cardinality: "one",
      await: cascadeCancel === "cascade" ? "none" : "terminal", join: cascadeCancel === "cascade" ? "none" : "one",
      policy: { ...policy, cascadeCancel } }, [], {
      bind: ({ input }) => ({ ...input, emplId: EidSchema.parse(cascadeCancel === "cascade" ? "10800001" : "10800002") }),
      deriveChildItemId: (_input, identity) => identity.canonicalItemId,
    }));
    return { steps: children.map(child => [{ key: child.id, label: child.id }, [child]]),
      result: result(Plan1Input, [], ({ input }) => input) };
  } }));
export const childMixedPolicyModules = [composeWorkflowModule(plan1Leaf, plan1Stores.stores),
  composeWorkflowModule(childMixedPolicyRoot, plan1Stores.stores)];

const childWaitGateLeaf = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-wait-gate-leaf", code: "fwg",
  steps: ({ gate, result }) => {
    const approval = gate({ id: "review", label: "Review", statusKey: "awaitingReview", result: z.strictObject({ approved: z.boolean() }) }, []);
    return { steps: [[{ key: "review", label: "Review" }, [approval]]], result: result(Plan1Output, [], ({ input }) => ({
      eid: input.emplId, disposition: input.text, providerState: input.text,
    })) };
  } }));

export function childWaitModules(mode: "gate" | "blocked" | "manual" | "manual-recovery" | "review-recovery") {
  const middle = compileWorkflow(defineWorkflow({ ...common, id: `fixture-child-wait-${mode}-middle`, code: "fwm",
    steps: ({ delegate, gate, result }) => {
      const child = delegate({ id: "child", target: mode === "gate"
        ? { id: childWaitGateLeaf.descriptor.id, input: Plan1Input, result: Plan1Output } : leaf,
        edgeId: "child", cardinality: "one", await: "terminal", join: "one",
        policy: { ...policy, onChildFailed: mode.endsWith("recovery") ? "fail-parent" : "block-parent",
          afterChildRetry: mode === "manual" || mode.endsWith("recovery") ? "manual-parent-resume" : "resume-parent" } }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      if (mode !== "review-recovery") {
        return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
      }
      const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, [child]);
      const next = delegate({ id: "next", target: leaf, edgeId: "next", cardinality: "one", await: "terminal", join: "one", policy }, [review],
        { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800002") }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]], [{ key: "review", label: "Review" }, [review]],
        [{ key: "next", label: "Next" }, [next]]], result: result(Plan1Input, [next], ({ input }) => input) };
    } }));
  const root = compileWorkflow(defineWorkflow({ ...common, id: `fixture-child-wait-${mode}-root`, code: "fwr",
    steps: ({ delegate, result }) => {
      const child = delegate({ id: "child", target: { id: middle.descriptor.id, input: Plan1Input, result: Plan1Input },
        edgeId: "child", cardinality: "one", await: "terminal", join: "one", policy }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
    } }));
  return { root, middle, leaf: mode === "gate" ? childWaitGateLeaf : plan1Leaf,
    modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(childWaitGateLeaf, plan1Stores.stores),
      composeWorkflowModule(middle, plan1Stores.stores), composeWorkflowModule(root, plan1Stores.stores)] };
}

export const childSettledReviewRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-settled-review", code: "fsr",
  steps: ({ delegate, task, gate, result }) => {
    const members = delegate({ id: "members", target: leaf, edgeId: "members", cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" } }, [],
    { bind: ({ input }) => [input], deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const reviewData = task({ id: "review-data", contract: plan1Contract, replay: "always-rerun" },[members],({ input,outputs }) => ({ ...input, mode: "ok" as const, text: JSON.stringify(outputs.members.map(member => member.state)) }));
    const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, [reviewData]);
    return { steps: [[{ key: "members", label: "Members" }, [members]], [{ key: "review-data", label: "Review data" },[reviewData]],[{ key: "review", label: "Review" }, [review]]],
      result: result(Plan1Input,[review],({ input }) => input) };
  } }));
export const childSettledReviewModules = { root: childSettledReviewRoot,
  modules: [composeWorkflowModule(plan1Leaf,plan1Stores.stores),composeWorkflowModule(childSettledReviewRoot,plan1Stores.stores)] };

export const childSettledObservationRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-settled-observation", code: "fso",
  steps: ({ delegate, result }) => {
    const members = delegate({ id: "members", target: leaf, edgeId: "members", cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" } }, [],
    { bind: ({ input }) => [input, { ...input, emplId: EidSchema.parse("10800001") }], deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "members", label: "Members" }, [members]]], result: result(Plan1Input,[],({ input }) => input) };
  } }));
export const childSettledObservationModules = { root: childSettledObservationRoot,
  modules: [composeWorkflowModule(plan1Leaf,plan1Stores.stores),composeWorkflowModule(childSettledObservationRoot,plan1Stores.stores)] };

function revisedMembershipRoot(id: string, code: string, lookupTarget: typeof leaf,
  contract: typeof plan1Contract | typeof plan1ExpiringContract = plan1Contract) { return compileWorkflow(defineWorkflow({ ...common, id, code,
  steps: ({ delegate, task, result }) => {
    const pages = delegate({ id: "pages", target: lookupTarget, edgeId: "pages", cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" } }, [], { bind: ({ input }) => [
      { ...input, emplId: EidSchema.parse("10800001"), mode: "ok" as const, text: "page" },
      { ...input, emplId: EidSchema.parse("10800002"), text: input.text === "blank" ? "blank" : "page" },
    ], deriveChildItemId: (_input,identity) => identity.canonicalItemId });
    const build = task({ id: "build", contract, replay: "always-rerun" },[pages],({ input,outputs }) => {
      const records = outputs.pages.flatMap(page => page.state === "done" && page.output.providerState !== "blank" ? [page.output.eid] : []);
      const current = records.length > 1 ? input.text === "empty" ? [] : input.text === "replace" ? records.slice(1) : records : records;
      return { ...input, mode: "ok" as const, text: JSON.stringify(current) };
    });
    const lookups = delegate({ id: "lookups", target: lookupTarget, edgeId: "lookups", cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" } },[build], {
      bind: ({ input,outputs }) => {
        const records = z.array(EidSchema).parse(JSON.parse(outputs.build.providerState));
        return (input.text === "group" ? records.slice(0,1) : records).map(emplId => ({ ...input, emplId, mode: "ok" as const, text: "lookup" }));
      },
      sourceRecordIds: ({ input,outputs }) => {
        const records = z.array(EidSchema).parse(JSON.parse(outputs.build.providerState)).map(eid => StableRecordIdSchema.parse(`${"a".repeat(64)}#fictional-review#${eid.endsWith("1") ? 1 : 2}`));
        return input.text === "group" ? records.length === 0 ? [] : [records] : records.map(record => [record]);
      },
      deriveChildItemId: (_input,identity) => identity.canonicalItemId,
    });
    return { steps: [[{ key: "pages", label: "Pages" },[pages]],[{ key: "build", label: "Review" },[build]],[{ key: "lookups", label: "Lookups" },[lookups]]],
      result: result(Plan1Input,[],({ input }) => input) };
  } })); }
export const childRevisedMembershipRoot = revisedMembershipRoot("fixture-child-revised-membership","frm",leaf);
export const childRevisedExpiringRoot = revisedMembershipRoot("fixture-child-revised-expiring","fre",{ ...leaf, id: plan1ExpiringLeaf.descriptor.id },plan1ExpiringContract);
export const childRevisedMembershipModules = { root: childRevisedMembershipRoot,
  modules: [composeWorkflowModule(plan1Leaf,plan1Stores.stores),composeWorkflowModule(childRevisedMembershipRoot,plan1Stores.stores)] };
export const childRevisedExpiringModules = { root: childRevisedExpiringRoot,
  modules: [composeWorkflowModule(plan1ExpiringLeaf,plan1ExpiringStores.stores),
    composeWorkflowModule(childRevisedExpiringRoot,plan1ExpiringStores.stores)] };

const childRetriedGateLeaf = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-retried-gate-leaf", code: "fgl",
  steps: ({ task, gate, result }) => {
    const read = task({ id: "read", contract: plan1Contract, replay: "checkpoint" }, [], ({ input }) => input);
    const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, [read]);
    return { steps: [[{ key: "read", label: "Read" }, [read]], [{ key: "review", label: "Review" }, [review]]],
      result: result(Plan1Output, [read, review], ({ outputs }) => outputs.read) };
  } }));
const childRetriedGateRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-child-retried-gate-root", code: "fgr",
  steps: ({ delegate, result }) => {
    const child = delegate({ id: "child", target: { id: childRetriedGateLeaf.descriptor.id, input: Plan1Input, result: Plan1Output },
      edgeId: "child", cardinality: "one", await: "terminal", join: "one", policy: { ...policy, onChildFailed: "block-parent" } }, [],
    { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
  } }));
export const childRetriedGateModules = { root: childRetriedGateRoot, leaf: childRetriedGateLeaf,
  modules: [composeWorkflowModule(childRetriedGateLeaf, plan1Stores.stores), composeWorkflowModule(childRetriedGateRoot, plan1Stores.stores)] };

const twoReviewRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-two-review-groups", code: "ftg",
  steps: ({ delegate, gate, result }) => {
    const groups = (["identities", "signers"] as const).map(id => delegate({
      id, target: leaf, edgeId: id, cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" },
    }, [], {
      bind: ({ input }) => [{ ...input, emplId: EidSchema.parse(id === "identities" ? "10800001" : "10800002") }],
      deriveChildItemId: (_input, identity) => identity.canonicalItemId,
    }));
    const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, groups);
    return { steps: [...groups.map(group => [{ key: group.id, label: group.id }, [group]] as const),
      [{ key: "review", label: "Review" }, [review]]], result: result(Plan1Input, [review], ({ input }) => input) };
  } }));
export const twoReviewModules = { root: twoReviewRoot,
  modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(twoReviewRoot, plan1Stores.stores)] };

const manualThenWaitRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-manual-then-wait", code: "fmw",
  steps: ({ delegate, result }) => {
    const first = delegate({ id: "first", target: leaf, edgeId: "first", cardinality: "one", await: "terminal", join: "one",
      policy: { ...policy, onChildFailed: "block-parent", afterChildRetry: "manual-parent-resume" } }, [],
    { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const second = delegate({ id: "second", target: leaf, edgeId: "second", cardinality: "one", await: "terminal", join: "one", policy }, [first],
      { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800002") }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "first", label: "First" }, [first]], [{ key: "second", label: "Second" }, [second]]],
      result: result(Plan1Input, [second], ({ input }) => input) };
  } }));
export const manualThenWaitModules = { root: manualThenWaitRoot,
  modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(manualThenWaitRoot, plan1Stores.stores)] };
