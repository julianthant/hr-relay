import { OnbaseLookupDocuments, type OnbaseLookupInputValue } from "../../../models/systems/onbase/read-documents.js";
import { reuseTask, type WorkflowTimelineGroup } from "../../../workflow-kit/workflow-definition.js";

export const readOnbaseDocuments = (step: WorkflowTimelineGroup) => reuseTask(step,
  { id: "lookup", contract: OnbaseLookupDocuments, replay: "always-rerun" },
  (input: OnbaseLookupInputValue) => input);
