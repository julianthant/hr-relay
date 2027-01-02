import { describe, expect, it } from "vitest";
import { PUBLIC_WORKFLOWS } from "../../../../src/workflows/registry.js";
import { WORKFLOW_SOURCES } from "../../../../src/dashboard/app/workflow-sources.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { runPickerGroups } from "../../../../src/dashboard/surfaces/run-start/run-start-picker-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { workflowNavigationGroups } from "../../../../src/dashboard/surfaces/shell/workflow-rail-model.js";
import { buildWorkflowCatalog, servedLaunchWorkflows } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-start.js";

const LISTED_ORDER = [
  "person-lookup",
  "ucpath-transaction-lookup",
  "onbase-lookup",
  "process-eid",
  "separations",
  "i9-check-start",
  "onboarding",
  "work-study",
  "emergency-contact",
  "oath-signature",
  "oath-upload",
  "onbase-import",
  "crm-doc-download",
] as const;

const served = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
const catalog = buildWorkflowCatalog(served, WORKFLOW_SOURCES);
const flat = <T extends { entry: { id: string }; members: readonly { entry: { id: string } }[] }>(groups: readonly { entries: readonly T[] }[]) =>
  groups.flatMap(group => group.entries.flatMap(node => [node.entry.id, ...node.members.map(member => member.entry.id)]));

describe("workflow order across every list", () => {
  it("lists served workflows by rail category, then the order the sources declare, with Emergency Contact under Documents", () => {
    expect(catalog.map(entry => entry.id)).toEqual(LISTED_ORDER);
    expect(catalog.every(entry => entry.source === "served")).toBe(true);
    expect(catalog.filter(entry => entry.categoryId === "Separations").map(entry => entry.id)).toEqual(["separations", "i9-check-start"]);
    expect(Object.keys(WORKFLOW_SOURCES).filter(id => LISTED_ORDER.some(listed => listed === id))).toEqual([
      "separations", "onboarding", "person-lookup", "ucpath-transaction-lookup",
      "work-study", "emergency-contact", "oath-signature", "oath-upload", "onbase-import", "onbase-lookup", "i9-check-start", "crm-doc-download", "process-eid",
    ]);
  });

  it("keeps hidden workflows out of every list", () => {
    for (const id of Object.entries(WORKFLOW_SOURCES).filter(([, source]) => source === "hidden").map(([hidden]) => hidden)) {
      expect(catalog.map(entry => entry.id)).not.toContain(id);
    }
    expect(catalog.map(entry => entry.id)).not.toContain("ocr");
  });

  it("keeps the Assistant-only UCPath check out of the public registry, rail and Start run picker", () => {
    expect(served.find(flow => flow.workflowId === "ucpath-check")?.inputRun).toMatchObject({
      state: "present", surface: { assistantOnly: true },
    });
    expect(PUBLIC_WORKFLOWS.map(({ definition }) => definition.id)).not.toContain("ucpath-check");
    expect(WORKFLOW_SOURCES["ucpath-check"]).toBe("assistant-only");
    expect(flat(workflowNavigationGroups(catalog))).not.toContain("ucpath-check");
    expect(flat(runPickerGroups(catalog, ""))).not.toContain("ucpath-check");
    expect(buildWorkflowCatalog(served, WORKFLOW_SOURCES, undefined, "served").find(entry => entry.id === "ucpath-check"))
      .toMatchObject({ label: "Check in UCPath", launch: { state: "unavailable" } });
  });

  it("orders the rail and collapsed tiles", () => {
    expect(flat(workflowNavigationGroups(catalog))).toEqual(LISTED_ORDER);
  });

  it("orders the Start run list and its picker", () => {
    expect(servedLaunchWorkflows(catalog).map(flow => flow.workflowId)).toEqual(LISTED_ORDER);
    expect(flat(runPickerGroups(catalog, ""))).toEqual(LISTED_ORDER);
  });
});
