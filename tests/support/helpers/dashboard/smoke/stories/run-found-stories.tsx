import type { UcpathFoundPresentation } from "../../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-model.js";
import { logTimelineSample } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { exampleDecision, FOUND_TRANSACTIONS } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import type { Story } from "../story-catalogue.js";
import { panel } from "./run-panel-host.js";

const STEP_ID = "submit-termination";
const found = (title: string, findings: UcpathFoundPresentation) => panel(title, {
  steps: [{ id: STEP_ID, time: "09:31:03", title: "Submit termination", system: "UCPath", entries: [
    { id: STEP_ID, kind: "decision", time: "09:31:03", decision: { ...exampleDecision("parked"), screenshots: undefined, findings } },
  ] }],
  timeline: logTimelineSample("reading"), initialStepId: STEP_ID,
}, "[aria-label='UCPath found transactions']");

export const FOUND = {
  selected: { ...found("An exact transaction selected", FOUND_TRANSACTIONS),
    play: async page => { await page.getByRole("radio", { name: "Select transaction T009000001" }).check(); } },
  "five-rows": found("Transactions found in UCPath after an unclear submit", FOUND_TRANSACTIONS),
  loading: found("Reading transactions", { state: "loading" }),
  checking: found("Checking a submission again", { state: "checking" }),
  unavailable: found("Submission could not be confirmed", { state: "unavailable" }),
  empty: found("No matching transactions", { ...FOUND_TRANSACTIONS, rows: [] }),
  partial: found("No confirmed matches in a partial list", { ...FOUND_TRANSACTIONS, complete: false, rows: [] }),
  unverified: found("One result from an unverified list", { ...FOUND_TRANSACTIONS, authoritative: false, rows: FOUND_TRANSACTIONS.rows.slice(0, 1) }),
} satisfies Record<string, Story>;
