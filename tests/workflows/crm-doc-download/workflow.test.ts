import { expect, it } from "vitest";
import { CrmDocDownloadInput } from "../../../src/models/workflows/crm-doc-download/input.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { workflowPlanning } from "../../../src/workflow-kit/workflow.js";
import { crmDocDownloadWorkflow } from "../../../src/workflows/crm-doc-download/workflow.js";

const { title } = workflowPlanning(compileWorkflow(crmDocDownloadWorkflow).descriptor);

it.each([
  ["fixture@example.test", "1 person"],
  ["fixture@example.test; second@example.test", "2 people"],
])("titles the CRM download for %s as %s", (people, expected) => {
  expect(title(CrmDocDownloadInput.parse({ people }))).toBe(expected);
});
