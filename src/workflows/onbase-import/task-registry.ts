import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readOnbaseImportResultTask } from "./tasks/read-result.js";

export const onbaseImportStore = defineWorkflowStore("onbase-import", { readResult: readOnbaseImportResultTask });
