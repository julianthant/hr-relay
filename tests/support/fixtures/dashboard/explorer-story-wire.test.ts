import { describe, expect, it } from "vitest";
import { resolveExplorer, visible } from "../../../../src/dashboard/surfaces/explorer/explorer-spec.js";
import { WorkflowExplorerWireSchema } from "../../../../src/models/dashboard/explorer.js";
import wire from "./explorer-story-wire.json" with { type: "json" };
import { FIXTURE_EXPLORER_WIRE } from "./fixture-explorer.js";
import { EXPLORER_STORY_WORKFLOW_ID } from "./explorer-story-fixtures.js";

describe("the Explorer story copy", () => {
  it("holds the served wire with only the onboarding workflow", () => {
    const served = { ...FIXTURE_EXPLORER_WIRE, workflows: FIXTURE_EXPLORER_WIRE.workflows.filter(workflow => String(workflow.id) === EXPLORER_STORY_WORKFLOW_ID) };
    const { buildId: _copied, ...copied } = wire;
    const { buildId: _served, ...current } = JSON.parse(JSON.stringify(served)) as typeof wire;
    expect(copied).toEqual(current);

    const [onboarding] = WorkflowExplorerWireSchema.parse(wire).workflows;
    expect(onboarding?.id).toBe(EXPLORER_STORY_WORKFLOW_ID);
    if (onboarding === undefined) throw new Error("The Explorer story has no Onboarding workflow");
    const initial = resolveExplorer(onboarding.reviewSpec, {}, {});
    expect(initial.values).toMatchObject({ mode: "new-hire", "dry-run": "false" });
    expect(initial.stop?.value).toBe("launch-held");
    expect(initial.steps).toEqual([]);
    expect(initial.sessions).toEqual([]);

    const preview = resolveExplorer(onboarding.reviewSpec, { "dry-run": "true" }, {});
    const blocks = preview.steps.flatMap(step => visible(step.blocks, preview.values));
    expect(preview.stop).toBeUndefined();
    expect(preview.values).toMatchObject({ "roster-choice": "waits", "i9-lookup-result": "checked", "hire-create": "dry-run" });
    expect(blocks).toContainEqual(expect.objectContaining({ kind: "starts", workflowId: "i9-lookup" }));
    expect(blocks.filter(block => block.kind === "click").map(block => block.target)).toContain("Search");
    expect(blocks.filter(block => block.kind === "click").map(block => block.target)).not.toContain("Save and Submit");
  });
});
