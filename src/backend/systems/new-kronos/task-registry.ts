import { readCompensationWorkHistoryTask } from "./tasks/read-compensation-work-history.js";
import { defineBrowserStore } from "../../../workflow-kit/task-registry.js";
import { newKronosDriver } from "./driver-declaration.js";
import { newKronosSession } from "./session-provider.js";
import { readSeparationTimecardTask } from "./tasks/read-separation-timecard.js";
import { searchEmployeeTask } from "./tasks/search-employee.js";


export const newKronosStore = defineBrowserStore("new-kronos", newKronosDriver, newKronosSession, {
  readCompensationWorkHistory: readCompensationWorkHistoryTask,
  searchEmployee: searchEmployeeTask,
  readSeparationTimecard: readSeparationTimecardTask,
});
