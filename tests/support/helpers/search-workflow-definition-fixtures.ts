import { SearchPersonOrg } from "../../../src/models/systems/ucpath/search-person-org.js";
import { defineReferenceCheck } from "../../../src/workflow-kit/reference-check.js";
import { workflowContractFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { flattenEntries } from "../../../src/workflow-kit/workflow-entry-graph.js";
import { z } from "zod";
import type { WorkflowAuthor, WorkflowDefinitionSpec } from "../../../src/workflow-kit/workflow-definition.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { PersonLookupCanonicalInput, PersonLookupInput } from "../../../src/workflows/person-lookup/workflow.js";
import type { ChildVisibility } from "../../../src/models/workflow/delegation-policy.js";





type Author = WorkflowAuthor<typeof PersonLookupInput>;
type Authored = ReturnType<WorkflowDefinitionSpec<typeof PersonLookupInput, z.ZodType>["steps"]>;

export function createSearchWorkflowDefinitionFixtures() {
  const lookupInput = ({ input }: { input: z.output<typeof PersonLookupInput> }) =>
    input.mode === "match"
      ? { kind: "by-name" as const, name: `${input.lastName}, ${input.firstName}`, keepNonHdh: false }
      : !("emplId" in input)
      ? { kind: "by-name" as const, name: input.name ?? "Fixture Person", keepNonHdh: input.keepNonHdh }
      : { kind: "by-eid" as const, emplId: input.emplId };

  function fixtureWorkflow(id: string, steps: (author: Author) => Authored, delegationDisplay?: ChildVisibility,
    referenceCheck?: WorkflowDefinitionSpec<typeof PersonLookupInput, z.ZodType>["referenceCheck"]) {
    return defineWorkflow({
      id,
      version: 1,
      code: "fx",
      label: "Fixture",
      icon: "Search",
      category: "search",
      input: PersonLookupInput,
      canonicalInput: PersonLookupCanonicalInput,
      inputSubject: "eid",
      surface: { shape: "single" },
      enqueue: "reject-active",
      actions: STANDARD_WORKFLOW_ACTIONS,
      surfaces: {},
      ...(delegationDisplay === undefined ? {} : { capabilities: { review: false, editData: false, delegationDisplay } }),
      details: [],
      identity: { matchKey: () => "fixture" },
      presentation: { title: () => "Fixture" },
      scenarios: ["person-lookup/happy-by-eid"],
      role: defineWorkflowRole({ kind: "standalone" }),
      steps,
      ...(referenceCheck === undefined ? {} : { referenceCheck }),
    });
  }
  return { lookupInput, fixtureWorkflow };
}

export function parallelReferenceOrderFixture() {
  const { fixtureWorkflow, lookupInput } = createSearchWorkflowDefinitionFixtures();
  const definition = fixtureWorkflow("parallel-reference-order", author => {
    const first = author.task({ id: "first", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
    const second = author.task({ id: "second", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
    const last = author.task({ id: "last", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
    const cohort = author.parallel({ id: "cohort", join: "all", failure: "fail-fast" }, [
      { id: "left", leaves: [first] }, { id: "right", leaves: [second] },
    ]);
    return { steps: [[{ key: "checks", label: "Checks" }, [cohort]], [{ key: "last", label: "Last" }, [last]]],
      result: author.result(z.strictObject({ value: z.string() }), [], () => ({ value: "done" })) };
  }, undefined, defineReferenceCheck({ key: "eid", outputs: { first: { eid: "selection.selected.emplId" } } }));
  const { descriptor, contracts } = compileWorkflow(definition);
  const legacy = workflowContractFingerprint({ id: definition.id, version: definition.version, input: definition.input,
    canonicalInput: definition.canonicalInput, result: definition.result.schema, contracts, referenceFields: definition.referenceCheck,
    requiredWorkbookFields: definition.requiredWorkbookFields, workbookReference: definition.workbookReference, workbookCheck: definition.workbookCheck,
    graph: flattenEntries(definition.steps).map(entry => ({ id: entry.id, kind: entry.kind, dependsOn: entry.references.map(ref => ref.id) })),
  });
  return { descriptor, legacy };
}
