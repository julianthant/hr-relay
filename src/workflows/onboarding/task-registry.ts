import { readWritePlanTask } from "./tasks/read-write-plan.js";
import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readHirePlanTask } from "./tasks/read-hire-plan.js";
import { matchHireSubjectTask } from "./tasks/match-hire-subject.js";
import { readOtherHiresTask } from "./tasks/read-other-hires.js";
import { readI9LookupTask } from "./tasks/read-i9-lookup.js";
import { readI9ProfilePlanTask } from "./tasks/read-i9-profile-plan.js";

export const onboardingStore = defineWorkflowStore("onboarding", {
  readWritePlan: readWritePlanTask, readHirePlan: readHirePlanTask, matchHireSubject: matchHireSubjectTask, readOtherHires: readOtherHiresTask,
  readI9Lookup: readI9LookupTask, readI9ProfilePlan: readI9ProfilePlanTask,
});
