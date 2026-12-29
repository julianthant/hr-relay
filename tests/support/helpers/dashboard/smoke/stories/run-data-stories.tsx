import { CAPTURED_STEPS, DATA_STEPS, MANY_CAPTURED_STEPS } from "../../../../fixtures/dashboard/run-data-story-steps.js";
import { decisionSteps, RUN_DECISIONS } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { defineSurface } from "../story-catalogue.js";
import { dataPanel } from "./run-panel-host.js";

export const RUN_DATA_STORIES = defineSurface("run-panel", { data: {
  recorded: dataPanel("Recorded values of a finished run", { steps: DATA_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  captured: dataPanel("Recorded values with the screenshots of each step", { steps: CAPTURED_STEPS, timeline: [], summary: { facts: [{ label: "EID", value: "10000001" }], ended: true } }),
  "many-captures": dataPanel("A long run with one screenshot in every step", { steps: MANY_CAPTURED_STEPS, timeline: [] }),
  partial: dataPanel("Recorded values with one that could not be read", { steps: DATA_STEPS.slice(1), timeline: [] }),
  pending: dataPanel("A run with nothing recorded yet", { steps: [], timeline: [] }),
  empty: dataPanel("A finished run with nothing recorded", { steps: [], timeline: [], summary: { facts: [], ended: true } }),
  waiting: { ...dataPanel("Recorded values while a decision waits", { steps: [...DATA_STEPS, ...decisionSteps("run-decision-entry", RUN_DECISIONS["write-parked"]).slice(-1)], timeline: [] }),
    play: async page => { await page.getByRole("button", { name: "View data", exact: true }).click(); } },
} });
