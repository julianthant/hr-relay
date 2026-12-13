import { NewKronosReadSeparationTimecard } from "../../../../models/systems/new-kronos/read-separation-timecard.js";
import { NewKronosSearchEmployee } from "../../../../models/systems/new-kronos/search-employee.js";
import { SeparationsReadSeparationDates } from "../../../../models/workflows/separations/read-separation-dates.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const KRONOS_TIMECARD_STEP = defineWorkflowStep({
  key: "kronos-timecard",
  label: "Kronos timecard",
});

export const TIMECARD_SEARCH_NODE = "timecard-search";
export const TIMECARD_NODE = "timecard";
export const DATES_NODE = "dates";

const kronosTimecardEntries = defineStepEntries(KRONOS_TIMECARD_STEP);

export const timecardSearchNode = kronosTimecardEntries.task(TIMECARD_SEARCH_NODE, NewKronosSearchEmployee, {
  label: "Timecard Search",
  replay: "always-rerun",
});

export const timecardNode = kronosTimecardEntries.task(TIMECARD_NODE, NewKronosReadSeparationTimecard, {
  label: "Timecard",
  replay: "checkpoint",
});

export const datesNode = kronosTimecardEntries.task(DATES_NODE, SeparationsReadSeparationDates, {
  label: "Reconciled Dates",
  replay: "checkpoint",
});
