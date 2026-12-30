import { readCompensationWorkHistoryTask } from "./tasks/read-compensation-work-history.js";
import { readWorkStudyClockInTask } from "./tasks/read-work-study-clock-in.js";
import { defineBrowserStore } from "../../../workflow-kit/task-registry.js";
import { newKronosDriver } from "./driver-declaration.js";
import { newKronosSession } from "./session-provider.js";
import { readSeparationTimecardTask } from "./tasks/read-separation-timecard.js";
import { searchEmployeeTask } from "./tasks/search-employee.js";
import { readPayRuleHistoryTask } from "./tasks/read-pay-rule-history.js";
import { matchPayRuleTask } from "./tasks/match-pay-rule.js";
import { stagePayRuleTask } from "./tasks/stage-pay-rule.js";
import { savePayRuleTask } from "./tasks/save-pay-rule.js";
import { verifyPayRuleTask } from "./tasks/verify-pay-rule.js";

export const newKronosStore = defineBrowserStore("new-kronos", newKronosDriver, newKronosSession, {
  readCompensationWorkHistory: readCompensationWorkHistoryTask,
  readWorkStudyClockIn: readWorkStudyClockInTask,
  searchEmployee: searchEmployeeTask,
  readSeparationTimecard: readSeparationTimecardTask,
  readPayRuleHistory: readPayRuleHistoryTask,
  matchPayRule: matchPayRuleTask,
  stagePayRule: stagePayRuleTask,
  savePayRule: savePayRuleTask,
  verifyPayRule: verifyPayRuleTask,
});
