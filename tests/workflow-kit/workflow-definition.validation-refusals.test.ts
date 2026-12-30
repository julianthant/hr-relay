import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SearchPersonOrg } from "../../src/models/systems/ucpath/search-person-org.js";
import { compileWorkflow, projectRunTimeline } from "../../src/workflow-kit/workflow-definition.js";
import { workStudyWorkflow } from "../../src/workflows/work-study/workflow.js";
import { createSearchWorkflowDefinitionFixtures } from "../support/helpers/search-workflow-definition-fixtures.js";

const { fixtureWorkflow, lookupInput } = createSearchWorkflowDefinitionFixtures();

describe("workflow definition validation refusals", () => {
  it("refuses timeline groups that contain no entries at all", () => {
    expect(() => fixtureWorkflow("empty-timeline", ({ result }) => ({
      steps: [[{ key: "search", label: "Search" }, []]],
      result: result(z.string(), [], () => "done"),
    }))).toThrow("workflow empty-timeline requires at least one entry");
  });

  it("refuses distinct timeline groups with the same label", () => {
    expect(() => fixtureWorkflow("duplicate-label", ({ task, result }) => {
      const search = task({ id: "search", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      const verify = task({ id: "verify", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      return {
        steps: [
          [{ key: "search", label: "Lookup" }, [search]],
          [{ key: "verify", label: "Lookup" }, [verify]],
        ],
        result: result(z.string(), [], () => "done"),
      };
    })).toThrow('workflow duplicate-label repeats timeline group label "Lookup"');
  });

  it("refuses an empty group in a timeline that contains entries", () => {
    expect(() => fixtureWorkflow("empty-group", ({ task, result }) => {
      const search = task({ id: "search", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      return {
        steps: [
          [{ key: "search", label: "Search" }, [search]],
          [{ key: "verify", label: "Verify" }, []],
        ],
        result: result(z.string(), [], () => "done"),
      };
    })).toThrow('workflow empty-group timeline group "verify" has no entries');
  });

  it("refuses a substep whose dependency is listed later in the same step", () => {
    const definition = fixtureWorkflow("reversed-substeps", ({ task, result }) => {
      const first = task({ id: "first", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      const second = task({ id: "second", contract: SearchPersonOrg, replay: "checkpoint" }, [first], lookupInput);
      return {
        steps: [[{ key: "lookup", label: "Lookup" }, [second, first]]],
        result: result(z.strictObject({ value: z.string() }), [], () => ({ value: "done" })),
      };
    });
    expect(() => compileWorkflow(definition)).toThrow(/step "lookup".*"second".*later substep "first"/u);
  });

  it("refuses a repeated reference to an admitted entry", () => {
    expect(() => fixtureWorkflow("repeated-reference", ({ task, result }) => {
      const search = task({ id: "search", contract: SearchPersonOrg, replay: "checkpoint" }, [], lookupInput);
      const verify = task({ id: "verify", contract: SearchPersonOrg, replay: "checkpoint" }, [search, search], lookupInput);
      return {
        steps: [[{ key: "lookup", label: "Lookup" }, [search, verify]]],
        result: result(z.string(), [], () => "done"),
      };
    })).toThrow('workflow entry "verify" repeats reference "search"');
  });
});

it("projects the compiled Work-Study run timeline with reference comparisons and review gates", () => {
  const { descriptor } = compileWorkflow(workStudyWorkflow);
  const timeline = projectRunTimeline(descriptor);
  expect(projectRunTimeline(structuredClone({ timeline: descriptor.timeline, nodes: descriptor.nodes.map(({ id }) => ({ id })) }))).toEqual(timeline);

  expect(timeline.map(({ key, label, system, nodes, referenceCheck }) => ({
    key, label, system, nodes, referenceCheck,
  }))).toMatchInlineSnapshot(`
    [
      {
        "key": "ucpath-auth",
        "label": "Sign in to UCPath",
        "nodes": [
          {
            "id": "reference-fields-start",
            "label": "Compare reference fields",
          },
          {
            "id": "reference-field-review-start",
            "label": "Review reference spreadsheet differences",
          },
          {
            "id": "paypath-position",
            "label": "Open PayPath Actions for the employee",
          },
          {
            "id": "reference-fields-paypath-position",
            "label": "Compare reference fields",
          },
          {
            "id": "reference-field-review-paypath-position",
            "label": "Review reference spreadsheet differences",
          },
        ],
        "referenceCheck": {
          "label": "Check reference spreadsheets",
          "nodeIds": [
            "reference-fields-start",
            "reference-fields-paypath-position",
          ],
        },
        "system": "ucpath",
      },
      {
        "key": "transaction",
        "label": "Submit work-study transaction",
        "nodes": [
          {
            "id": "transaction-plan",
            "label": "Plan work-study transaction",
          },
          {
            "id": "active-status",
            "label": "Verify active employment and PayPath date",
          },
          {
            "id": "review-work-study-date",
            "label": "Review the verified hire date",
          },
          {
            "id": "kronos-clock-in",
            "label": "Verify a current-month New Kronos In punch",
          },
          {
            "id": "save-transaction",
            "label": "Save and Submit the work-study transaction",
          },
        ],
        "referenceCheck": undefined,
        "system": "ucpath",
      },
    ]
  `);
});
