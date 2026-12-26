import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readSignersTask } from "./tasks/read-signers.js";
export const oathUploadStore = defineWorkflowStore("oath-upload", { readSigners: readSignersTask });
