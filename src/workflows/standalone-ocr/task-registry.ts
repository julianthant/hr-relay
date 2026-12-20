import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readStandaloneOcrReview } from "./tasks/read-review.js";

export const standaloneOcrStore = defineWorkflowStore("standalone-ocr", { readReview: readStandaloneOcrReview });
