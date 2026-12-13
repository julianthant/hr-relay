import { expect, it } from "vitest";
import { CrmDocDownloadInput } from "../../../src/models/workflows/crm-doc-download/input.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { workflowPlanning } from "../../../src/workflow-kit/workflow.js";
import { crmDocDownloadWorkflow } from "../../../src/workflows/crm-doc-download/workflow.js";

it("switches the CRM download title from singular to plural when a second person is added", () => {
  const { title } = workflowPlanning(compileWorkflow(crmDocDownloadWorkflow).descriptor);
  const first = "fixture@example.test";
  expect(title(CrmDocDownloadInput.parse({ people: first }))).toBe("1 person");
  expect(title(CrmDocDownloadInput.parse({ people: `${first}; second@example.test` }))).toBe("2 people");
});
