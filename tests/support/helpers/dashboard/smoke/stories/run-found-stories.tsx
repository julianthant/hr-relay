import type { UcpathFoundPresentation } from "../../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-model.js";
import { UcpathFoundTransactions } from "../../../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-transactions.js";
import { logTimelineSample } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { FOUND_TRANSACTIONS } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import type { LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { Story } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";

const STEP_ID = "submit-termination";
const steps: readonly LogStep[] = [{ id: STEP_ID, time: "09:31:03", title: "Submit termination", system: "UCPath", entries: [
  { id: "submit-note", kind: "note", time: "09:31:03", message: "Submit gave no clear answer." },
] }];

const found = (title: string, presentation: UcpathFoundPresentation) => panel(title, {
  steps, timeline: logTimelineSample("reading"), initialStepId: STEP_ID,
  afterStep: id => id === STEP_ID
    ? <div className="col-start-2 mt-4 min-w-0"><UcpathFoundTransactions attemptLabel="Attempt 1" presentation={presentation} onDecision={noop} /></div> : undefined,
}, "[aria-label='UCPath found transactions']");

export const FOUND = {
  "five-rows": found("Transactions found in UCPath after an unclear submit", FOUND_TRANSACTIONS),
  loading: found("Reading transactions", { state: "loading" }),
  checking: found("Checking a submission again", { state: "checking" }),
  unavailable: found("Submission could not be confirmed", { state: "unavailable" }),
  empty: found("No matching transactions", { ...FOUND_TRANSACTIONS, rows: [] }),
  partial: found("No confirmed matches in a partial list", { ...FOUND_TRANSACTIONS, complete: false, rows: [] }),
  unverified: found("One result from an unverified list", { ...FOUND_TRANSACTIONS, authoritative: false, rows: FOUND_TRANSACTIONS.rows.slice(0, 1) }),
} satisfies Record<string, Story>;
