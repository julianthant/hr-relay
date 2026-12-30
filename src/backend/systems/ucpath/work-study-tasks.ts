import { readWorkStudyAssignmentTask } from "./tasks/read-work-study-assignment.js";
import { readPayPathPositionTask } from "./tasks/read-paypath-position.js";
import { stagePayPathWorkStudyTask } from "./tasks/stage-paypath-work-study.js";
import { submitPayPathWorkStudyTask } from "./tasks/submit-paypath-work-study.js";
import { matchPayPathWorkStudyTask } from "./tasks/match-paypath-work-study.js";
import { verifyPayPathWorkStudyTask } from "./tasks/verify-paypath-work-study.js";

export const workStudyTasks = Object.freeze({
  readWorkStudyAssignment: readWorkStudyAssignmentTask,
  readPayPathPosition: readPayPathPositionTask,
  stagePayPathWorkStudy: stagePayPathWorkStudyTask, submitPayPathWorkStudy: submitPayPathWorkStudyTask,
  probePayPathWorkStudy: matchPayPathWorkStudyTask, verifyPayPathWorkStudy: verifyPayPathWorkStudyTask,
});
