import { LogsNotLoaded } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { ROSTER_CONFLICT_RUN, ROSTER_FOUR_ROWS_RUN, ROSTER_SHARED_NUMBER_RUN } from "../../../../fixtures/dashboard/roster-conflict-run.js";
import { CAPTURED_STEPS, DATA_STEPS, MANY_CAPTURED_STEPS, SAME_SECOND_GONE_STEPS, SAME_SECOND_MOVED_STEPS, SAME_SECOND_STEPS } from "../../../../fixtures/dashboard/run-data-story-steps.js";
import { decisionSteps, RUN_DECISIONS } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { dataPanel } from "./run-panel-host.js";

const behindDecision = (...story: Parameters<typeof dataPanel>): Story => ({ ...dataPanel(...story),
  play: async page => { await page.getByRole("button", { name: "View data", exact: true }).click(); } });

export const RUN_DATA_STORIES = defineSurface("run-panel", { data: {
  recorded: dataPanel("Recorded values of a finished run", { steps: DATA_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  captured: dataPanel("Recorded values with the screenshots of each step", { steps: CAPTURED_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  "same-second": dataPanel("Ordinary and submit screenshots taken in the same second", { steps: SAME_SECOND_STEPS, timeline: [] }),
  "same-second-moved": dataPanel("The same screenshots in another order with one more", { steps: SAME_SECOND_MOVED_STEPS, timeline: [] }),
  "same-second-gone": dataPanel("The same screenshots without the second one", { steps: SAME_SECOND_GONE_STEPS, timeline: [] }),
  "same-second-not-refreshed": { ...dataPanel("The same screenshots under a failed refresh", { steps: SAME_SECOND_STEPS, timeline: [], cover: <LogsNotLoaded /> }), ready: "[data-log-cover]" },
  "many-captures": dataPanel("A long run with one screenshot in every step", { steps: MANY_CAPTURED_STEPS, timeline: [] }),
  partial: dataPanel("Recorded values with one that could not be read", { steps: DATA_STEPS.slice(1), timeline: [] }),
  pending: dataPanel("A run with nothing recorded yet", { steps: [], timeline: [] }),
  empty: dataPanel("A finished run with nothing recorded", { steps: [], timeline: [], summary: { facts: [], ended: true } }),
  waiting: behindDecision("Recorded values while a decision waits", { steps: [...DATA_STEPS, ...decisionSteps("run-decision-entry", RUN_DECISIONS["write-parked"]).slice(-1)], timeline: [] }),
  "roster-conflict": behindDecision("Two saved roster rows that disagree, while their choice waits in Logs", ROSTER_CONFLICT_RUN),
  "roster-shared-number": behindDecision("Two saved roster rows with the same row number, while their choice waits in Logs", ROSTER_SHARED_NUMBER_RUN),
  "roster-four-rows": behindDecision("Four saved roster rows that disagree, while their choice waits in Logs", ROSTER_FOUR_ROWS_RUN),
} });
