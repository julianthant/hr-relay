import type { z } from "zod";
import { ReadWorkbookResult } from "../../../models/processing/workbooks/read-result.js";
import type { ProcessEidResultsInput } from "../../../models/workflows/process-eid-results/input.js";
import { reuseTask, type WorkflowTimelineGroup } from "../../../workflow-kit/workflow-definition.js";

export const publishResults = (step: WorkflowTimelineGroup) => reuseTask(step,
  { id: "publish-results", contract: ReadWorkbookResult, replay: "checkpoint", dryRun: "stop-before-publish" }, (input: z.output<typeof ProcessEidResultsInput>) => input);
