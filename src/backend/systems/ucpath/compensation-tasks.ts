import { readCompensationEligibilityTask } from "./tasks/read-compensation-eligibility.js";
import { stageCompensationTask } from "./tasks/stage-compensation.js";
import { submitCompensationTask } from "./tasks/submit-compensation.js";
import { matchCompensationTask } from "./tasks/match-compensation.js";
import { verifyCompensationTask } from "./tasks/verify-compensation.js";

export const compensationTasks = Object.freeze({ readCompensationEligibility: readCompensationEligibilityTask,
  stageCompensation: stageCompensationTask, submitCompensation: submitCompensationTask, matchCompensation: matchCompensationTask, verifyCompensation: verifyCompensationTask });
