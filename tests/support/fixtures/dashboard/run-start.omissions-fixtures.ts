import { START_DOOR_ABSENCE } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import { type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../helpers/dashboard/mock-world/fixture-day.js";

export const SEPARATIONS_WORKFLOWS: readonly RunStartWorkflow[] = parseWorkflows(
  FIXTURE_START_PICKER_BOOTSTRAP.workflows,
).map((entry): RunStartWorkflow => {
  const start = entry.start;
  return {
    workflowId: String(entry.id),
    label: entry.label,
    categoryId: entry.categoryId,
    role: entry.role,
    icon: entry.icon,
    ...(entry.code === undefined ? {} : { code: entry.code }),
    ...(start.summary === undefined ? {} : { summary: start.summary }),
    enqueue: start.enqueue,
    version: start.version,
    steps: start.steps,
    inputRun:
      start.inputRun === undefined
        ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] }
        : { state: "present", surface: start.inputRun },
    spreadsheetIntake: start.spreadsheetIntake, requiredWorkbookFields: start.requiredWorkbookFields,
    workbookReference: start.workbookReference,
  };
});

export const SEPARATIONS = Object.freeze({ workflows: SEPARATIONS_WORKFLOWS, panelWorkflowId: "separations" });

export const SEPARATIONS_OMITTABLE_WRITES = Object.freeze({
  panelWorkflowId: "separations",
  workflows: SEPARATIONS_WORKFLOWS.map((workflow): RunStartWorkflow => workflow.workflowId !== "separations"
    ? workflow
    : {
      ...workflow,
      steps: workflow.steps.map((step): RunStartWorkflow["steps"][number] => {
        if (step.key === "ucpath-transaction") {
          return {
            ...step,
            control: {
              state: "omittable",
              forces: [],
              form: {
                fields: [
                  {
                    key: "transactionNumber",
                    label: "UCPath transaction number",
                    kind: "text",
                    help: "The T-number of the termination already filed in UCPath (T followed by 6–12 digits). This run files nothing in UCPath.",
                  },
                  {
                    key: "approvalStatus",
                    label: "Approval status",
                    kind: "enum",
                    values: ["Approved", "Manually Processed", "Pending"],
                    help: "The transaction's approval status as UCPath shows it now. Only a status that means the termination took effect can be asserted.",
                    replaces: { nodeId: "receipt", path: "approvalStatus" },
                  },
                ],
              },
            },
          };
        }
        if (step.key === "kuali-finalization") return { ...step, control: { state: "omittable", forces: [], form: { fields: [] } } };
        return step;
      }),
    }),
});

export const CASCADING_SEPARATIONS = Object.freeze({
  panelWorkflowId: "separations",
  workflows: SEPARATIONS_OMITTABLE_WRITES.workflows.map((workflow): RunStartWorkflow => workflow.workflowId !== "separations"
    ? workflow
    : {
      ...workflow,
      steps: workflow.steps.map((step) => step.key !== "kronos-timecard" || step.control.state !== "omittable"
        ? step
        : { ...step, control: { ...step.control, forces: ["ucpath-transaction"] } }),
    }),
});
