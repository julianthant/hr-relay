import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readUcpathCheckJobRowTask } from "./tasks/read-job-row.js";

export const ucpathCheckStore = defineWorkflowStore("ucpath-check", { readJobRow: readUcpathCheckJobRowTask });
