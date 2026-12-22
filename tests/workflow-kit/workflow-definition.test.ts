import assert from "node:assert/strict";
import { expectedReferenceStages } from "../support/fixtures/reference-check-graph.js";
import { createSearchWorkflowDefinitionFixtures } from "../support/helpers/search-workflow-definition-fixtures.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { taskStoreRegistry } from "../../src/backend/app/registries/task-registry.js";
import { SearchPersonOrg } from "../../src/models/systems/ucpath/search-person-org.js";
import { type RegisteredTaskStore } from "../../src/workflow-kit/task-registry.js";
import {
  type AnyWorkflowEntry,
  compileWorkflow,
  composeWorkflowModule,
  defineStepEntries,
  workflowDefinitionOf,
  workflowExplorerDeclaration,
} from "../../src/workflow-kit/workflow-definition.js";
import { defineWorkflowStep, descriptorRuntimeNodes } from "../../src/workflow-kit/workflow.js";
import { PersonLookupInput, personLookupWorkflow } from "../../src/workflows/person-lookup/workflow.js";
import { personLookupDescriptor } from "../support/helpers/registered-workflows.js";
import { ItemIdSchema, WorkflowIdSchema } from "../../src/rules/identity/ids.js";

const { lookupInput, fixtureWorkflow } = createSearchWorkflowDefinitionFixtures();

describe("workflow definition compiler", () => {
  for (const delegationDisplay of [undefined, "inline", "linked", "hidden-unless-failed"] as const) {
    it(`uses workflow visibility ${String(delegationDisplay)} as the default and preserves every explicit edge choice`, () => {
      const id = "visibility-default";
      const definition = fixtureWorkflow(id, author => {
        const children = ([undefined, "inline", "linked", "hidden-unless-failed"] as const).map((visibility, index) => author.delegate({
          id: `child-${index}`, target: { id: WorkflowIdSchema.parse("person-lookup"), input: PersonLookupInput, result: z.strictObject({}) },
          edgeId: `child-${index}`, cardinality: "one", await: "terminal", join: "one",
          policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent",
            ...(visibility === undefined ? {} : { visibility }) },
        }, [], { bind: () => ({ emplId: "10800000" }), deriveChildItemId: () => ItemIdSchema.parse("00000000-0000-4000-8000-000000000fe2") }));
        return { steps: [[{ key: "children", label: "Children" }, children]], result: author.result(z.strictObject({ state: z.literal("done") }), [], () => ({ state: "done" as const })) };
      }, delegationDisplay);
      const descriptor = compileWorkflow(definition).descriptor;
      const children = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "child-run");
      expect(children.map(node => node.policy.visibility)).toEqual([delegationDisplay ?? "inline", "inline", "linked", "hidden-unless-failed"]);
      for (const child of children) expect(child.policy).toMatchObject({
        onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent",
      });
    });
  }

  it("preserves an omitted task label when sharing a step identity", () => {
    const step = defineWorkflowStep({ key: "searching", label: "Search for person" });
    const entries = defineStepEntries(step);
    const unlabeled = entries.task("search", SearchPersonOrg, { replay: "checkpoint" });
    expect(unlabeled.step).toBe(step);
    expect(unlabeled).not.toHaveProperty("label");
    expect(entries.task("named", SearchPersonOrg, { label: "Named search", replay: "checkpoint" }).label).toBe("Named search");
  });

  it("validates outcome declarations against the result field and unique vocabulary", () => {
    const projection = personLookupWorkflow.outcomeProjection;
    assert.ok(projection);
    expect(compileWorkflow(personLookupWorkflow).descriptor.outcomeProjection).toEqual(projection);
    expect(() => compileWorkflow({ ...personLookupWorkflow, outcomeProjection: { ...projection, fieldPath: "activeStatus.missing" } })).toThrow(/result outcome projection/u);
    expect(() => compileWorkflow({ ...personLookupWorkflow, outcomeProjection: { ...projection, fieldPath: "activeStatus..state" } })).toThrow();
    expect(() => compileWorkflow({ ...personLookupWorkflow, outcomeProjection: { ...projection, fieldPath: "activeStatus.details" } })).toThrow(/result outcome projection/u);
    expect(() => compileWorkflow({ ...personLookupWorkflow, outcomeProjection: { ...projection, cases: [projection.cases[0], projection.cases[0]] } })).toThrow(/unique/u);
    expect(() => compileWorkflow({ ...personLookupWorkflow, outcomeProjection: { ...projection, cases: [{ value: "unknown-result", label: "Unknown", tone: "warning" }] } })).toThrow(/vocabulary/u);
  });
  it("validates declared result subtitle paths against the terminal result schema", () => {
    const projection = { fieldPath: "activeStatus.details.eid", display: "eid" as const };
    expect(compileWorkflow({ ...personLookupWorkflow, subtitleProjection: projection }).descriptor.subtitleProjection).toEqual(projection);
    expect(() => compileWorkflow({ ...personLookupWorkflow, subtitleProjection: { ...projection, fieldPath: "activeStatus.details.missing" } })).toThrow(/result subtitle projection/u);
    expect(() => compileWorkflow({ ...personLookupWorkflow, subtitleProjection: { ...projection, fieldPath: "activeStatus..eid" } })).toThrow();
  });
  it("exports the compiled ordered tuple product and refuses an uncompiled definition", () => {
    const declaration = workflowExplorerDeclaration(personLookupWorkflow);
    expect(declaration.map((group) => [group.key, group.label, group.entries.map((entry) => ({
      id: entry.id, nodeIds: entry.nodeIds.map(String), dependsOn: entry.dependsOn.map(String),
    }))])).toEqual([
      ["reference-check", "Reference spreadsheets", expectedReferenceStages(["start", "matching", "search-identity", "crm-identity", "active-status"])
        .flatMap(stage => stage.entries.map(({ id, nodeIds, dependsOn }) => ({ id, nodeIds, dependsOn })))],
      [
        "searching",
        "Search for person",
        [
          {
            id: "searching",
            nodeIds: [
              "searching"
            ],
            dependsOn: []
          },
          {
            id: "matching",
            nodeIds: [
              "matching"
            ],
            dependsOn: [
              "searching"
            ]
          },
          {
            id: "search-identity",
            nodeIds: [
              "search-identity"
            ],
            dependsOn: [
              "searching",
              "matching"
            ]
          }
        ]
      ],
      [
        "cross-verify",
        "Cross-check identity",
        [
          {
            id: "cross-verify",
            nodeIds: [
              "cross-verify"
            ],
            dependsOn: [
              "search-identity",
              "searching",
              "matching"
            ]
          },
          {
            id: "crm-identity",
            nodeIds: [
              "crm-identity"
            ],
            dependsOn: [
              "search-identity",
              "cross-verify",
              "searching",
              "matching"
            ]
          },
          {
            id: "crm-selected-record",
            nodeIds: [
              "crm-selected-record"
            ],
            dependsOn: [
              "crm-identity"
            ]
          },
          {
            id: "crm-results",
            nodeIds: ["crm-results"],
            dependsOn: ["search-identity", "crm-identity", "searching", "matching"]
          }
        ]
      ],
      [
        "active-status",
        "Read employment status",
        [
          {
            id: "verify-crm-recovery",
            nodeIds: ["verify-crm-recovery"],
            dependsOn: ["crm-identity", "crm-selected-record", "crm-results"]
          },
          {
            id: "crm-only-recovery",
            nodeIds: [
              "crm-only-recovery"
            ],
            dependsOn: [
              "crm-identity",
              "verify-crm-recovery"
            ]
          },
          {
            id: "active-status",
            nodeIds: [
              "active-status"
            ],
            dependsOn: [
              "search-identity",
              "crm-identity",
              "crm-only-recovery",
              "crm-selected-record",
              "crm-results"
            ]
          }
        ]
      ],
      ["crm-dates", "Read CRM dates", [{id: "crm-dates", nodeIds: ["crm-dates"], dependsOn: ["active-status"]}]],
    ]);
    expect(Object.isFrozen(declaration)).toBe(true);
    expect(Object.isFrozen(declaration[0]?.entries[0]?.nodeIds)).toBe(true);
    const uncompiled = fixtureWorkflow("uncompiled-explorer", ({ task, result }) => {
      const read = task({ id: "read", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      return { steps: [[{ key: "read", label: "Read" }, [read]]], result: result(z.string(), [], () => "done") };
    });
    expect(() => workflowExplorerDeclaration(uncompiled)).toThrow(/has no compiled definition/u);
  });

  it("derives execution order and edges from entry references while preserving tuple presentation order", () => {
    const graph = descriptorRuntimeNodes(personLookupDescriptor);
    const [start, match, search, crm, active] = expectedReferenceStages(["start", "matching", "search-identity", "crm-identity", "active-status"])
      .map(stage => stage.graph.map(({ id, dependsOn }) => ({ id, dependsOn })));

    expect(graph.map((node) => ({ id: String(node.id), dependsOn: node.dependsOn.map(String) }))).toEqual([
      ...start,
      {id: "searching", dependsOn: []},
      {id: "matching", dependsOn: ["searching"]},
      ...match,
      {id: "search-identity", dependsOn: ["searching", "matching"]},
      ...search,
      {id: "cross-verify", dependsOn: ["search-identity", "searching", "matching"]},
      {id: "crm-identity", dependsOn: ["search-identity", "cross-verify", "searching", "matching"]},
      ...crm,
      {id: "crm-selected-record", dependsOn: ["crm-identity"]},
      {id: "crm-results", dependsOn: ["search-identity", "crm-identity", "searching", "matching"]},
      {id: "verify-crm-recovery", dependsOn: ["crm-identity", "crm-selected-record", "crm-results"]},
      {id: "crm-only-recovery", dependsOn: ["crm-identity", "verify-crm-recovery"]},
      {id: "active-status", dependsOn: ["search-identity", "crm-identity", "crm-only-recovery", "crm-selected-record", "crm-results"]},
      ...active,
      {id: "crm-dates", dependsOn: ["active-status"]},
    ]);
    expect(personLookupWorkflow.steps.map(([group]) => group.key)).toEqual([
      "reference-check",
      "searching",
      "cross-verify",
      "active-status",
      "crm-dates",
    ]);
    expect(workflowDefinitionOf(personLookupDescriptor)).toBe(personLookupWorkflow);
    expect(compileWorkflow(personLookupWorkflow).descriptor).toBe(personLookupDescriptor);
    expect(personLookupWorkflow.kind).toBe("workflow-definition");
    expect(compileWorkflow(personLookupWorkflow).kind).toBe("compiled-workflow");
  });

  it("memoizes one compiled workflow per definition", () => {
    const compiled = compileWorkflow(personLookupWorkflow);
    expect(compileWorkflow(personLookupWorkflow)).toBe(compiled);
  });

  it("refuses unresolved references and dependency cycles by entry name", () => {
    expect(() => fixtureWorkflow("unresolved", ({ task, result }) => {
      const missing = task({ id: "missing", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      const consumer = task({ id: "consumer", contract: SearchPersonOrg, replay: "checkpoint" }, [missing], lookupInput);
      return {
        steps: [[{ key: "consumer", label: "Consumer" }, [consumer]]],
        result: result(z.string(), [], () => "done"),
      };
    })).toThrow(/workflow entry "consumer" references unresolved entry "missing"/u);

    expect(() => fixtureWorkflow("unresolved-result", ({ task, result }) => {
      const missing = task({ id: "missing", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      const declared = task({ id: "declared", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      return {
        steps: [[{ key: "declared", label: "Declared" }, [declared]]],
        result: result(z.string(), [missing], () => "done"),
      };
    })).toThrow(/workflow unresolved-result result references unresolved entry "missing"/u);

    expect(() => fixtureWorkflow("cycle", ({ task, result }) => {
      const firstReferences: AnyWorkflowEntry[] = [];
      const first = task({ id: "first", contract: SearchPersonOrg, replay: "checkpoint" }, firstReferences, lookupInput);
      const second = task({ id: "second", contract: SearchPersonOrg, replay: "checkpoint" }, [first], lookupInput);
      firstReferences.push(second);
      return {
        steps: [[{ key: "cycle", label: "Cycle" }, [first, second]]],
        result: result(z.string(), [], () => "done"),
      };
    })).toThrow(/workflow cycle dependency cycle: first -> second -> first/u);
  });

  it("derives exact module stores at the composition root and refuses an incomplete inventory", () => {
    const compiled = compileWorkflow(personLookupWorkflow);
    const withoutCrm = taskStoreRegistry.stores.filter(({ namespace }) => namespace !== "crm");
    const crm = taskStoreRegistry.stores.find(({ namespace }) => namespace === "crm");
    expect(crm).toBeDefined();
    if (crm === undefined) throw new Error("fixture registry is missing the crm store");

    expect(() => composeWorkflowModule(compiled, withoutCrm))
      .toThrow(/workflow person-lookup requires missing store crm/u);
    expect(() => composeWorkflowModule(compiled, [...taskStoreRegistry.stores, crm]))
      .toThrow(/workflow person-lookup found duplicate stores for crm/u);

    const wrongContractCrm = {
      ...crm,
      tasks: Object.fromEntries(Object.entries(crm.tasks).map(([key, task]) => [
        key,
        { ...task, contract: SearchPersonOrg },
      ])),
    } as RegisteredTaskStore;
    expect(() => composeWorkflowModule(
      compiled,
      taskStoreRegistry.stores.map((store) => store === crm ? wrongContractCrm : store),
    )).toThrow(/workflow person-lookup cannot resolve exact contract crm\/search-onboarding-records/u);

    const module = composeWorkflowModule(compiled, taskStoreRegistry.stores);
    expect(module.stores.map(({ namespace }) => String(namespace))).toEqual(["ucpath", "crm", "workbooks", "workflow:person-lookup"]);
    expect(module.role).toEqual({ kind: "composition" });
    expect(module.definition).toBe(personLookupWorkflow);

    const foreign = { ...compiled, definition: personLookupWorkflow };
    expect(() => composeWorkflowModule(foreign, taskStoreRegistry.stores))
      .toThrow(/workflow person-lookup module does not use the compiled workflow of its own definition/u);
  });
});
