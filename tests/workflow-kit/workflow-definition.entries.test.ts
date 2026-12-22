import assert from "node:assert/strict";
import { createSearchWorkflowDefinitionFixtures, parallelReferenceOrderFixture } from "../support/helpers/search-workflow-definition-fixtures.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SearchPersonOrg } from "../../src/models/systems/ucpath/search-person-org.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../src/workflow-kit/validation/module-role.js";
import { type AnyWorkflowEntry, type WorkflowAuthor, compileWorkflow, defineWorkflow, projectRunTimeline, workflowEntryKinds } from "../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes, workflowTerminalResultExecution } from "../../src/workflow-kit/workflow.js";
import { PersonLookupCanonicalInput, PersonLookupInput, personLookupWorkflow } from "../../src/workflows/person-lookup/workflow.js";
import { personLookupDescriptor } from "../support/helpers/registered-workflows.js";
import { UcpathDeletePendingTerminations } from "../../src/models/systems/ucpath/delete-pending-terminations.js";
import { UcpathReadPendingTerminationSet } from "../../src/models/systems/ucpath/read-pending-termination-set.js";
import { UcpathStagePendingTerminationSweep } from "../../src/models/systems/ucpath/stage-pending-termination-sweep.js";
import { ItemIdSchema, WorkflowIdSchema, EidSchema } from "../../src/rules/identity/ids.js";
import { compileFixtureWorkflow, everyEntryKindWorkflow } from "../support/fixtures/workflow-definition-fixtures.js";
import { projectStartSteps } from "../../src/backend/runs/start/step-selection.js";
import { CANONICAL_FIELDS } from "../../src/models/fields/registry.js";
import { CrmReadOnboardingRecord } from "../../src/models/systems/crm/read-onboarding-record.js";
import { defineCanonicalInput } from "../../src/models/workflow/canonical-input.js";
import { loadCheckpoint, RunCheckpointRecordSchema } from "../../src/models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { workflowContractFingerprint, taskImplFingerprint } from "../../src/workflow-kit/fingerprints.js";
import { flattenEntries } from "../../src/workflow-kit/workflow-entry-graph.js";
import { QUEUED_RUN } from "../support/fixtures/phase1f-run-fixtures.js";

const { lookupInput, fixtureWorkflow } = createSearchWorkflowDefinitionFixtures();

type Author = WorkflowAuthor<typeof PersonLookupInput>;

describe("workflow definition entry algebra", () => {
  const delegateLeaf = (author: Author, id: string, references: readonly AnyWorkflowEntry[] = []) => author.delegate({
    id, target: { id: WorkflowIdSchema.parse("person-lookup"), input: PersonLookupInput, result: z.strictObject({ value: z.string() }) }, edgeId: id,
    cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
  }, references, { bind: ({ input }) => input, deriveChildItemId: () => ItemIdSchema.parse("00000000-0000-4000-8000-000000000fe1") });

  function delegatePrerequisites(author: Author) {
    const prepare = author.task({ id: "prepare", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
    const left = delegateLeaf(author, "left"), right = delegateLeaf(author, "right", [prepare]);
    const lookups = author.parallel({ id: "lookups", join: "all", failure: "fail-fast" }, [
      { id: "left", leaves: [left] }, { id: "right", leaves: [right] },
    ]);
    return {
      steps: [[{ key: "prepare", label: "Prepare" }, [prepare]], [{ key: "lookups", label: "Lookups" }, [lookups]]] as const,
      result: author.result(z.strictObject({ value: z.string() }), [], () => ({ value: "done" })),
    };
  }

  it("refuses a step whose nested delegate needs a later step's result", () => {
    const definition = fixtureWorkflow("parallel-delegate-prerequisites-reversed", author => {
      const built = delegatePrerequisites(author);
      return { ...built, steps: [built.steps[1], built.steps[0]] };
    });
    expect(() => compileFixtureWorkflow(definition)).toThrow(/step "lookups".*later step "prepare"/u);
  });

  it("orders every delegate branch's external prerequisite before admitting the cohort", () => {
    const definition = fixtureWorkflow("parallel-delegate-prerequisites", delegatePrerequisites);
    const nodes = descriptorRuntimeNodes(compileFixtureWorkflow(definition).descriptor);
    expect(nodes.map(node => node.id)).toEqual(["prepare", "lookups", "left", "right"]);
    expect(nodes.find(node => node.id === "lookups")?.dependsOn).toEqual(["prepare"]);
  });

  it("places a generated review after the whole parallel operation and before the next step", () => {
    const { descriptor, legacy } = parallelReferenceOrderFixture();
    expect(descriptor.contractFingerprint).not.toBe(legacy);
    const order = ["reference-fields-start", "reference-field-review-start", "cohort", "first", "second",
      "reference-fields-first", "reference-field-review-first", "last"];
    expect(descriptorRuntimeNodes(descriptor).map(({ id }) => id)).toEqual(order);
    expect(projectRunTimeline(descriptor).flatMap(step => step.nodes.map(({ id }) => id))).toEqual(order);
  });

  it("refuses a checkpoint from an incompatible pre-reordering continuation", () => {
    const { descriptor, legacy } = parallelReferenceOrderFixture();
    const outputSchemaHash = deriveSchemaHash(SearchPersonOrg.output, "output");
    const implFingerprint = taskImplFingerprint(SearchPersonOrg);
    const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: descriptor.id, itemId: QUEUED_RUN.envelope.itemId,
      runId: QUEUED_RUN.envelope.runId, nodeId: "first", attempt: 1, claimGeneration: 1,
      descriptorVersion: descriptor.version, contractFingerprint: legacy, implFingerprint,
      output: { schemaHash: outputSchemaHash, value: SearchPersonOrg.example }, provenance: [], writtenAt: QUEUED_RUN.envelope.enqueuedAt });
    const expectation = { descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint, implFingerprint, outputSchemaHash };
    expect(loadCheckpoint(checkpoint, expectation, SearchPersonOrg.output)).toMatchObject({ found: false, reason: "contract-fingerprint-mismatch" });
    expect(loadCheckpoint(checkpoint, { ...expectation, contractFingerprint: legacy }, SearchPersonOrg.output)).toMatchObject({ found: true });
  });

  it("refuses a delegate cohort whose fan-out needs a sibling's result", () => {
    expect(() => fixtureWorkflow("parallel-delegate-sibling", author => {
      const left = delegateLeaf(author, "left"), right = delegateLeaf(author, "right", [left]);
      const lookups = author.parallel({ id: "lookups", join: "all", failure: "fail-fast" }, [
        { id: "left", leaves: [left] }, { id: "right", leaves: [right] },
      ]);
      return { steps: [[{ key: "lookups", label: "Lookups" }, [lookups]]], result: author.result(z.strictObject({ value: z.string() }), [], () => ({ value: "done" })) };
    })).toThrow(/parallel entry "lookups" with delegates cannot depend on a sibling leaf/u);
  });

  it("compiles every explicit entry kind into its existing node kind with the author's exact policies", () => {
    const compiled = compileFixtureWorkflow(everyEntryKindWorkflow);
    const definition = everyEntryKindWorkflow;
    expect(compiled.descriptor.contractFingerprint).toBe(workflowContractFingerprint({ id: definition.id, version: definition.version, input: definition.input,
      canonicalInput: definition.canonicalInput, result: definition.result.schema, contracts: compiled.contracts, referenceFields: definition.referenceCheck,
      requiredWorkbookFields: definition.requiredWorkbookFields, workbookReference: definition.workbookReference, workbookCheck: definition.workbookCheck,
      graph: flattenEntries(definition.steps).map(entry => ({ id: entry.id, kind: entry.kind, dependsOn: entry.references.map(ref => ref.id) })) }));
    const registered = compileWorkflow(personLookupWorkflow);
    expect(registered.descriptor.contractFingerprint).toBe(workflowContractFingerprint({ id: personLookupWorkflow.id, version: personLookupWorkflow.version,
      input: personLookupWorkflow.input, canonicalInput: personLookupWorkflow.canonicalInput, result: personLookupWorkflow.result.schema,
      contracts: registered.contracts, referenceFields: personLookupWorkflow.referenceCheck, requiredWorkbookFields: personLookupWorkflow.requiredWorkbookFields,
      workbookReference: personLookupWorkflow.workbookReference, workbookCheck: personLookupWorkflow.workbookCheck,
      graph: flattenEntries(personLookupWorkflow.steps).map(entry => ({ id: entry.id, kind: entry.kind, dependsOn: entry.references.map(ref => ref.id) })) }));
    expect(workflowEntryKinds(everyEntryKindWorkflow).toSorted())
      .toEqual(["delegate", "gate", "parallel", "task", "transaction"]);
    const nodes = descriptorRuntimeNodes(compiled.descriptor);
    const byId = new Map(nodes.map((node) => [String(node.id), node]));
    expect(nodes.map((node) => `${String(node.id)}:${node.kind}`).toSorted()).toEqual([
      "child:child-run",
      "crm-dates:task",
      "crm-record:task",
      "fan:parallel",
      "pending-set:task",
      "review:gate",
      "search:task",
      "sweep:transaction",
    ]);
    const fan = byId.get("fan");
    assert.ok(fan?.kind === "parallel");
    expect(fan.join).toBe("all");
    expect(fan.branches.map((branch) => ({ id: branch.id, nodes: branch.nodes.map(String) })))
      .toEqual([{ id: "record", nodes: ["crm-record"] }, { id: "dates", nodes: ["crm-dates"] }]);

    const order = nodes.map((node) => String(node.id));
    expect(order.indexOf("fan")).toBeLessThan(order.indexOf("crm-record"));
    expect(order.indexOf("fan")).toBeLessThan(order.indexOf("crm-dates"));
    const child = byId.get("child");
    assert.ok(child?.kind === "child-run");
    expect({ cardinality: child.cardinality, await: child.await, join: child.join, edgeId: String(child.edgeId) })
      .toEqual({ cardinality: "one", await: "terminal", join: "one", edgeId: "fixture-child-lookup" });
    expect(child.dependsOn.map(String)).toEqual(["review"]);
    const sweep = byId.get("sweep");
    assert.ok(sweep?.kind === "transaction");
    expect({ dryRun: sweep.dryRun, probePolicy: sweep.probePolicy, budget: sweep.probeToFenceMaxMs })
      .toEqual({ dryRun: "stop-after-prepare", probePolicy: "always", budget: 90_000 });

    expect(compiled.descriptor.timeline.map((group) => ({ key: group.key, nodes: group.nodes.map(({ id }) => String(id)) })))
      .toEqual([
        { key: "reads", nodes: ["search", "fan", "crm-record", "crm-dates"] },
        { key: "review", nodes: ["review", "child"] },
        { key: "sweep", nodes: ["pending-set", "sweep"] },
      ]);

    expect(compiled.storeNamespaces).toEqual(["ucpath", "crm"]);
  });

  it("refuses an implicit or unsupported control shape by name instead of inferring one", () => {
    const leaf = (author: Author, id: string) =>
      author.task({ id, contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
    expect(() => fixtureWorkflow("parallel-one-branch", (author) => {
      const fan = author.parallel({ id: "fan", join: "all", failure: "fail-fast" }, [
        { id: "only", leaves: [leaf(author, "a")] },
      ]);
      return { steps: [[{ key: "fan", label: "Fan" }, [fan]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/parallel entry "fan" requires at least two branches/u);

    expect(() => fixtureWorkflow("parallel-all-settled", (author) => {
      const fan = author.parallel({ id: "fan", join: "all-settled", failure: "fail-fast" }, [
        { id: "a", leaves: [leaf(author, "a")] },
        { id: "b", leaves: [leaf(author, "b")] },
      ]);
      return { steps: [[{ key: "fan", label: "Fan" }, [fan]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/join "all-settled", which the run executor does not interpret \(capability-unavailable\)/u);

    expect(() => fixtureWorkflow("parallel-leaf-in-tuple", (author) => {
      const a = leaf(author, "a");
      const b = leaf(author, "b");
      const fan = author.parallel({ id: "fan", join: "all", failure: "fail-fast" }, [
        { id: "a", leaves: [a] },
        { id: "b", leaves: [b] },
      ]);
      return {
        steps: [[{ key: "fan", label: "Fan" }, [fan, a]]],
        result: author.result(z.string(), [], () => "done"),
      };
    })).toThrow(/workflow entry "a" is a leaf of parallel entry "fan" and may not also appear in a timeline tuple/u);

    expect(() => fixtureWorkflow("parallel-leaf-twice", (author) => {
      const a = leaf(author, "a");
      const fan = author.parallel({ id: "fan", join: "all", failure: "fail-fast" }, [
        { id: "a", leaves: [a] },
        { id: "b", leaves: [a] },
      ]);
      return { steps: [[{ key: "fan", label: "Fan" }, [fan]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/parallel entry "fan" lists leaf "a" in more than one branch/u);

    expect(() => fixtureWorkflow("parallel-gate-leaf", (author) => {
      const review = author.gate({ id: "review", label: "Review", result: z.strictObject({ ok: z.boolean() }) }, []);
      const fan = author.parallel({ id: "fan", join: "all", failure: "fail-fast" }, [
        { id: "a", leaves: [leaf(author, "a")] },
        { id: "b", leaves: [review] },
      ]);
      return { steps: [[{ key: "fan", label: "Fan" }, [fan]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/leaf "review" is a gate entry; a parallel leaf is a task or delegate entry with its own evidence/u);

    const target = { id: WorkflowIdSchema.parse("person-lookup"), input: PersonLookupInput, result: z.strictObject({}) };
    const policy = {
      onChildFailed: "fail-parent",
      cascadeCancel: "cascade",
      afterChildRetry: "resume-parent",
      visibility: "inline",
    } as const;
    expect(() => fixtureWorkflow("delegate-shape", (author) => {
      const child = author.delegate({
        id: "child", target, edgeId: "fixture-edge", cardinality: "one", await: "terminal", join: "all", policy,
      }, [], { bind: () => ({ emplId: "10800000" }), deriveChildItemId: () => ItemIdSchema.parse("00000000-0000-4000-8000-000000000fe2") });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/delegate entry "child" declares cardinality\/await\/join one\/terminal\/all, which is not one of the typed child-run shapes/u);

    expect(() => fixtureWorkflow("delegate-edge", (author) => {
      const child = author.delegate({
        id: "child", target, edgeId: "Not A Slug", cardinality: "one", await: "terminal", join: "one", policy,
      }, [], { bind: () => ({ emplId: "10800000" }), deriveChildItemId: () => ItemIdSchema.parse("00000000-0000-4000-8000-000000000fe2") });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/delegation edge id must be kebab-case/u);

    expect(() => fixtureWorkflow("transaction-budget", (author) => {
      const pendingSet = author.task({ id: "pending-set", contract: UcpathReadPendingTerminationSet, replay: "checkpoint" }, [], () => ({ emplId: "10800000", expectedName: "Fixture, Person" }));
      const sweep = author.transaction({
        id: "sweep",
        prepare: UcpathStagePendingTerminationSweep,
        commit: UcpathDeletePendingTerminations,
        dryRun: "stop-after-prepare",
        probePolicy: "always",
        probeToFenceMaxMs: 0,
      }, [pendingSet], {
        prepareBind: ({ outputs }) => ({ emplId: "10800000", expectedName: "Fixture, Person", observedSet: outputs["pending-set"] }),
        commitBind: ({ outputs }) => ({ emplId: "10800000", expectedName: "Fixture, Person", observedSet: outputs["pending-set"] }),
      });
      return { steps: [[{ key: "sweep", label: "Sweep" }, [pendingSet, sweep]]], result: author.result(z.string(), [], () => "done") };
    })).toThrow(/transaction entry "sweep" requires a positive integer probeToFenceMaxMs budget/u);
  });
});

const Input = z.strictObject({ emplId: EidSchema, expectedName: CANONICAL_FIELDS.fullName.schema });
const CanonicalInput = defineCanonicalInput(
  Input,
  z.strictObject({ emplId: EidSchema, expectedName: CANONICAL_FIELDS.fullName.schema }),
  [{ emplId: "10800000", expectedName: "Fixture, Person" }],
);
const ResultSchema = z.strictObject({ verified: z.boolean() });

type Grouping = (entries: Readonly<{ search: AnyWorkflowEntry; verify: AnyWorkflowEntry }>) =>
  readonly (readonly [Readonly<{ key: string; label: string }>, readonly AnyWorkflowEntry[]])[];

function variant(id: string, code: string, grouping: Grouping) {
  return defineWorkflow({
    id,
    version: 1,
    code,
    label: "Grouping proof",
    icon: "Search",
    category: "operations",
    input: Input,
    canonicalInput: CanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input) => `eid:${input.emplId}` },
    presentation: { title: (input) => `EID ${input.emplId}` },
    scenarios: ["grouping-proof/happy"],
    role: defineWorkflowRole({ kind: "standalone" }),
    steps: ({ task, result }) => {
      const search = task({ id: "search", contract: SearchPersonOrg, label: "Search", replay: "checkpoint" }, [], ({ input }) => ({
        kind: "by-eid" as const, emplId: input.emplId,
      }));
      const verify = task({ id: "verify", contract: CrmReadOnboardingRecord, label: "Verify", replay: "checkpoint" }, [search], ({ input }) => ({
        eid: input.emplId, name: input.expectedName,
      }));
      return {
        steps: grouping({ search, verify }),
        result: result(ResultSchema, [verify], ({ outputs }) => ({ verified: outputs.verify.state === "found" })),
      };
    },
  });
}

describe("grouping/options-only change", () => {
  it("changes only the definition: the compiled graph is identical while every generic grouping projection follows the tuples", () => {
    const twoGroups = compileFixtureWorkflow(variant("grouping-proof-two", "gpa", ({ search, verify }) => [
      [{ key: "search", label: "Search" }, [search]],
      [{ key: "verify", label: "Verify" }, [verify]],
    ]));
    const oneGroup = compileFixtureWorkflow(variant("grouping-proof-one", "gpb", ({ search, verify }) => [
      [{ key: "reads", label: "Reads (renamed)" }, [search, verify]],
    ]));

    const graph = (compiled: typeof twoGroups) => descriptorRuntimeNodes(compiled.descriptor).map((node) => ({
      id: String(node.id),
      kind: node.kind,
      dependsOn: node.dependsOn.map(String),
      contract: node.kind === "task" ? String(node.uses.id) : undefined,
    }));
    assert.deepEqual(graph(oneGroup), graph(twoGroups), "the executable graph does not follow grouping");
    assert.deepEqual(oneGroup.contracts, twoGroups.contracts);
    assert.deepEqual(oneGroup.storeNamespaces, twoGroups.storeNamespaces);

    assert.deepEqual(twoGroups.descriptor.timeline.map(({ key, label, nodes }) => ({ key, label, nodes: nodes.map(({ id }) => String(id)) })), [
      { key: "search", label: "Search", nodes: ["search"] },
      { key: "verify", label: "Verify", nodes: ["verify"] },
    ]);
    assert.deepEqual(oneGroup.descriptor.timeline.map(({ key, label, nodes }) => ({ key, label, nodes: nodes.map(({ id }) => String(id)) })), [
      { key: "reads", label: "Reads (renamed)", nodes: ["search", "verify"] },
    ]);
    assert.equal(twoGroups.descriptor.timelineDeclared, false, "single-entry groups keyed by node id are the default timeline");
    assert.equal(oneGroup.descriptor.timelineDeclared, true);
    assert.deepEqual(projectStartSteps(oneGroup.descriptor).map(({ key, label }) => ({ key, label })), [
      { key: "reads", label: "Reads (renamed)" },
    ]);
    assert.deepEqual(projectStartSteps(twoGroups.descriptor).map(({ key, label }) => ({ key, label })), [
      { key: "search", label: "Search" },
      { key: "verify", label: "Verify" },
    ]);
  });
});

describe("canonical awaited child terminal evidence", () => {
  it("refuses a many-child result dependency instead of inventing one child identity", () => {
    assert.throws(() => compileWorkflow(defineWorkflow({
      id: "fixture-child-result-parent", version: 1, code: "fcr", label: "Child result parent", icon: "Search", category: "operations",
      input: personLookupDescriptor.input, canonicalInput: PersonLookupCanonicalInput, inputSubject: "eid",
      surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
      surfaces: {}, details: [], identity: { matchKey: () => "child-fixture" }, presentation: { title: () => "Child parent" },
      scenarios: ["fixture-child-result/parent"], role: defineWorkflowRole({ kind: "standalone" }),
      steps: ({ delegate, result }) => {
        const common = { id: "child", target: { id: personLookupDescriptor.id, input: personLookupDescriptor.input, result: workflowTerminalResultExecution(personLookupDescriptor).schema }, edgeId: "fixture-child-result-edge", await: "terminal" as const,
          policy: { onChildFailed: "fail-parent" as const, cascadeCancel: "cascade" as const, afterChildRetry: "resume-parent" as const, visibility: "inline" as const } };
        const child = delegate({ ...common, cardinality: "many", join: "all" }, [], { bind: ({ input }) => [input], deriveChildItemId: () => ItemIdSchema.parse(QUEUED_RUN.envelope.itemId) });
        return { steps: [[{ key: "child", label: "Child" }, [child]]],
          result: result(z.strictObject({ state: z.literal("done") }), [child], ({ outputs }) => z.object({ state: z.literal("done") }).parse(outputs.child)) };
      },
    })), /owns no output schema/);
  });
});
