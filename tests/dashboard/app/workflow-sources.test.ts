import { describe, expect, it } from "vitest";
import { PRODUCT_WORKFLOW_COMPOSITION, WORKFLOW_SOURCES, workflowSource } from "../../../src/dashboard/app/workflow-sources.js";

const RETIRED = ["old-kronos-reports"];

describe("the product workflow sources", () => {
  it("declare workflow sources and exclude retired mock workflows", () => {
    expect(new Set(Object.values(WORKFLOW_SOURCES))).toEqual(new Set(["served", "assistant-only", "hidden"]));
    for (const id of RETIRED) expect(() => workflowSource(id)).toThrow("WORKFLOW_SOURCE_UNDECLARED");
  });

  it("keeps CRM Document Download, which the backend registers, hidden until it is ready", () => {
    expect(workflowSource("crm-doc-download")).toBe("hidden");
  });

  it("keeps Kronos Pay Rules out of the product workflow list", () => {
    expect(workflowSource("kronos-pay-rule")).toBe("hidden");
  });
  it("serves the independently executable Oath Signature workflow", () => {
    expect(workflowSource("oath-upload")).toBe("served");
    expect(workflowSource("oath-signature")).toBe("served");
  });

  it("serve every surface from the server", () => {
    expect(PRODUCT_WORKFLOW_COMPOSITION.harness).toBeUndefined();
    expect(PRODUCT_WORKFLOW_COMPOSITION.sessionsHarness).toBeUndefined();
    expect(PRODUCT_WORKFLOW_COMPOSITION.useActivityReport).toBeUndefined();
  });
});
