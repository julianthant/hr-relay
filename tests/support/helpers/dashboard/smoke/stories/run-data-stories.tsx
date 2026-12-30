import { ROSTER_CONFLICT_RUN, ROSTER_FOUR_ROWS_RUN, ROSTER_SEVERAL_DIFFERENCES_RUN, ROSTER_SHARED_NUMBER_RUN } from "../../../../fixtures/dashboard/roster-conflict-run.js";
import { CAPTURED_STEPS, DATA_STEPS, MANY_CAPTURED_STEPS } from "../../../../fixtures/dashboard/run-data-story-steps.js";
import { decisionSteps, RUN_DECISIONS } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import type { LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { LogsNotLoaded } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { dataPanel, READY } from "./run-panel-host.js";

const MISSING_CAPTURE_STEPS: readonly LogStep[] = [
  { id: "person", title: "Search for person", system: "UCPath", time: "09:10:00", entries: [{ kind: "note", id: "capture", time: "09:10:00", message: "Screenshot unavailable." }] },
];

const behindDecision = (...story: Parameters<typeof dataPanel>): Story => ({ ...dataPanel(...story),
  play: async page => { await page.getByRole("button", { name: "View data", exact: true }).click(); } });

export const RUN_DATA_STORIES = defineSurface("run-panel", { data: {
  recorded: dataPanel("Recorded values of a finished run", { steps: DATA_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  captured: dataPanel("Recorded values with the screenshots of each step", { steps: CAPTURED_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  "many-captures": dataPanel("A long run with one screenshot in every step", { steps: MANY_CAPTURED_STEPS, timeline: [] }),
  partial: dataPanel("Recorded values with one that could not be read", { steps: DATA_STEPS.slice(1), timeline: [] }),
  "facts-unavailable": dataPanel("Recorded values while the key facts are unavailable", { steps: DATA_STEPS, timeline: [], summary: { facts: [], factsUnavailable: true, ended: true } }),
  unavailable: dataPanel("A finished run whose key facts are unavailable", { steps: [], timeline: [], summary: { facts: [], factsUnavailable: true, ended: true } }),
  pending: dataPanel("A run with nothing recorded yet", { steps: [], timeline: [] }),
  empty: dataPanel("A finished run with nothing recorded", { steps: [], timeline: [], summary: { facts: [], ended: true } }),
  "screenshot-unavailable": dataPanel("A finished run whose only screenshot could not be read", { steps: MISSING_CAPTURE_STEPS, timeline: [], summary: { facts: [], factsUnavailable: false, ended: true } }),
  "facts-and-screenshot-unavailable": dataPanel("A finished run whose key facts and only screenshot are unavailable", { steps: MISSING_CAPTURE_STEPS, timeline: [], summary: { facts: [], factsUnavailable: true, ended: true } }),
  "refresh-failed": { ...dataPanel("Recorded values that could not refresh", { steps: DATA_STEPS, timeline: [], cover: <LogsNotLoaded /> }), ready: READY },
  waiting: behindDecision("Recorded values while a decision waits", { steps: [...DATA_STEPS, ...decisionSteps("run-decision-entry", RUN_DECISIONS["write-parked"]).slice(-1)], timeline: [] }),
  "roster-conflict": behindDecision("Two saved roster rows that disagree, while their choice waits in Logs", ROSTER_CONFLICT_RUN),
  "roster-shared-number": behindDecision("Two saved roster rows with the same row number, while their choice waits in Logs", ROSTER_SHARED_NUMBER_RUN),
  "roster-several-differences": behindDecision("Two saved roster rows that disagree in several values, while their choice waits in Logs", ROSTER_SEVERAL_DIFFERENCES_RUN),
  "roster-four-rows": behindDecision("Four saved roster rows that disagree, while their choice waits in Logs", ROSTER_FOUR_ROWS_RUN),
} });
