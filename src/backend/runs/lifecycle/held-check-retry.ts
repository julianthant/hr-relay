import type { AnyTask } from "../../../workflow-kit/task.js";
import { readOnboardingDatesTask } from "../../systems/crm/tasks/read-onboarding-dates.js";
import { readOnboardingRecordTask } from "../../systems/crm/tasks/read-onboarding-record.js";
import { readJobSummaryTask } from "../../systems/ucpath/tasks/read-job-summary.js";
import { searchPersonOrgAssignmentsTask, searchPersonOrgTask } from "../../systems/ucpath/tasks/search-person-org.js";

const reads: readonly AnyTask[] = Object.freeze([
  readOnboardingDatesTask, readOnboardingRecordTask, readJobSummaryTask, searchPersonOrgAssignmentsTask, searchPersonOrgTask,
]);

export function retryingReads() {
  return reads;
}
