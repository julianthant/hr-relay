import type { ActionCommandKeySchema } from "../../../models/dashboard/actions.js";
import type { RunDecisionType } from "../../../models/dashboard/run-decision.js";
import type { z } from "zod";

type ActionCommand = z.infer<typeof ActionCommandKeySchema>;

export type DeclaredSend =
  | Readonly<{ via: "action" | "row-action"; command: ActionCommand }>
  | Readonly<{ via: "gate-arm" }>
  | Readonly<{ via: "start-plan" }>
  | Readonly<{ via: "command"; family: string; type: string }>;

export type DeclaredOption = Readonly<{ id: string; label: string; hint?: string; send: DeclaredSend }>;

export type DecisionDeclaration = Readonly<{
  title: string;
  options: readonly DeclaredOption[];
  choiceLabel?: string;
  recommended: readonly string[];
  gateArms?: true;
  projected?: false;
}>;

const cancelRun: DeclaredOption = { id: "cancel-run", label: "Cancel run", send: { via: "row-action", command: "cancel" } };
const annotate = { via: "command", family: "failure-resolution", type: "annotate-failure" } as const;
export const SAVED_ANSWER_HINT = "Relay checks for a match and records confirmation.";
export const SAVED_STAYS_PARKED_HINT = "Saved leaves the save unresolved";
export const BATCH_STOPPED_HINT = "Files nothing; the batch was stopped.";
const checkAgain: DeclaredOption = { id: "check-again", label: "Check again", hint: "Files nothing.", send: { via: "action", command: "check-parked-write" } };
export const MARK_READ_BACK_FAILED: DeclaredOption = { id: "mark-as-failed", label: "Mark as failed", hint: "Ends the run without resolving the save",
  send: { via: "action", command: "fail-read-back" } };
const parkedWrite: readonly DeclaredOption[] = [
  checkAgain,
  { id: "saved", label: "Saved", hint: SAVED_ANSWER_HINT, send: { via: "action", command: "recheck-write" } },
  { id: "not-saved", label: "Not saved, write it again", send: { via: "action", command: "resolve-write-absent" } },
  MARK_READ_BACK_FAILED,
];
export const withdrawnFileAgainLabel = (system: string): string => `Withdrawn in ${system}, file again`;

export type ParkedWriteRecord = Readonly<{ record: string; system: string; act: "Submit" | "Save" | "Import" | "Run" | "Validate and Save";
  check: string; again: string; savedStaysParked?: true; byHand?: string;
  context?: string;
  id?: Readonly<{ segment: number; prefix?: string; where: (id: string) => string }> }>;
export const PARKED_WRITE_RECORDS: Readonly<Record<string, ParkedWriteRecord>> = Object.freeze({
  "ucpath/create-termination": { record: "termination", system: "UCPath", act: "Submit", check: "Smart HR Transactions", again: "file it again",
    id: { segment: 1, where: id => `Smart HR Transactions for ${id}` } },
  "ucpath/delete-pending-terminations": { record: "pending termination removal", system: "UCPath", act: "Save", check: "Smart HR Transactions", again: "remove them again",
    id: { segment: 1, where: id => `Smart HR Transactions for ${id}` } },
  "ucpath/submit-paypath-work-study": { record: "work-study transaction", system: "UCPath", act: "Submit", savedStaysParked: true, check: "Smart HR Transactions", again: "file it again",
    id: { segment: 1, where: id => `Smart HR Transactions for ${id}` } },
  "ucpath/save-sct-draft": { record: "salary cost transfer draft", system: "UCPath", act: "Save",
    context: "Check the draft in Review Salary Cost Transfer",
    check: "Review Salary Cost Transfer for the draft", again: "save it again" },
  "ucpath/create-sct-redistribution": { record: "salary cost transfer redistribution", system: "UCPath", act: "Run",
    context: "Check the redistribution groups in UCPath",
    check: "the redistribution groups in Review Salary Cost Transfer", again: "run it again" },
  "ucpath/save-sct-validation": { record: "salary cost transfer validation", system: "UCPath", act: "Validate and Save",
    context: "Check the saved validation in UCPath",
    check: "the saved validation in Review Salary Cost Transfer", again: "validate and save it again" },
  "ucpath/submit-sct": { record: "salary cost transfer", system: "UCPath", act: "Submit",
    context: "Check the submission status in UCPath",
    check: "the submission status in Review Salary Cost Transfer", again: "submit it again" },
  "ucpath/create-hire": { record: "hire", system: "UCPath", act: "Submit", check: "Smart HR Transactions", again: "file it again",
    byHand: "Check both people in UCPath. If they differ, file the intended hire there." },
  "ucpath/save-emergency-contact": { record: "emergency contact", system: "UCPath", act: "Save", check: "the employee's emergency contacts", again: "save it again" },
  "ucpath/save-oath-signature": { record: "Oath Signature date", system: "UCPath", act: "Save", check: "the employee's Oath Signature in Person Profile", again: "save it again" },
  "ucpath/submit-compensation": { record: "compensation transaction", system: "UCPath", act: "Submit", check: "the employee's PayPath transaction", again: "file it again" },
  "kuali/save-separation-finalization": { record: "separation document", system: "Kuali", act: "Save", check: "the separation document", again: "save it again",
    id: { segment: 0, prefix: "kuali:", where: id => `document ${id} in Kuali` } },
  "servicenow/submit-inquiry": { record: "HR inquiry", system: "ServiceNow", act: "Submit", savedStaysParked: true, check: "the saved inquiry and its attached PDF",
    context: "Check the inquiry and its PDF in ServiceNow", again: "submit it again" },
  "i9/create-profile": { record: "I-9 profile", system: "I-9", act: "Save", check: "the employee's I-9 profile", again: "save it again" },
  "i9/create-remote-record": { record: "remote I-9 record", system: "I-9", act: "Submit", check: "the employee's I-9 records", again: "submit it again" },
  "new-kronos/save-pay-rule": { record: "pay rule", system: "New Kronos", act: "Save", check: "the employee's dated pay rules", again: "save it again",
    context: "Check the pay rule in New Kronos People" },
  "onbase/upload-import": { record: "document", system: "OnBase", act: "Import", check: "the employee's documents", again: "import it again" },
});

export const savedRecordSystem = (taskId: string): string => PARKED_WRITE_RECORDS[taskId]?.system ?? "the target system";

export const manualFinish = (taskId: string, reviewSavedHire = false): string => {
  const system = savedRecordSystem(taskId), saved = PARKED_WRITE_RECORDS[taskId];
  if (saved?.byHand === undefined) return `Check and finish it in ${system}. Relay cannot save this record again.`;
  return reviewSavedHire ? "File by hand only if this is a different hire and no earlier save is still open."
    : `${saved.byHand} If they match, file only a missing hire.`;
};

export const finishByHand = (system: string): string => `Finish this record in ${system}, then choose ${MARK_READ_BACK_FAILED.label}.`;

export const otherTransactionHoldMessage = (taskId: string): string =>
  `${savedRecordSystem(taskId)} shows another transaction for this person. Check it, then choose ${MARK_READ_BACK_FAILED.label}.`;

export function notSavedHoldMessage(taskId: string, unproved: "earlier-read" | "earlier-results" | "new-save" | "earlier-save"): string {
  const system = savedRecordSystem(taskId);
  if (unproved === "earlier-save") return `An earlier run may already have saved this record, so nothing was saved again in ${system}. Open the earlier run.`;
  if (unproved === "earlier-read") return `Relay could not check the earlier results of this run, so nothing was saved again in ${system}. Try again.`;
  if (unproved === "new-save") return `Relay found no saved record in ${system}, but it could not start the new save. Nothing was saved again. Try again.`;
  return `Relay cannot confirm the earlier results of this run, so nothing was saved again. ${finishByHand(system)}`;
}

export const DECISION_CATALOG: Readonly<Record<RunDecisionType, DecisionDeclaration>> = Object.freeze({
  "identity-mismatch": { choiceLabel: "Next step", title: "Is this the right person?", recommended: ["approve"], options: [
    { id: "approve", label: "Approve match", send: { via: "action", command: "resolve-gate" } },
    { id: "reject", label: "Reject match", hint: "Stops the run.", send: { via: "action", command: "resolve-gate" } },
  ] },
  "pick-row": { title: "Pick a row", recommended: ["confirm"], options: [
    { id: "confirm", label: "Confirm row", send: { via: "action", command: "resolve-workbook-reference-row" } },
  ] },
  "review-before-write": { choiceLabel: "Next step", title: "Review before writing", recommended: [], gateArms: true, options: [] },
  "write-parked": { choiceLabel: "Answer", title: "Did the write save?", recommended: ["saved", "check-again"], options: parkedWrite },
  "write-unknown": { choiceLabel: "Answer", title: "Did the write save?", recommended: ["saved", "check-again"], options: parkedWrite },
  "read-back-failed": { choiceLabel: "Next step", title: "The write saved, but the read-back failed", recommended: ["check-again"], options: [
    checkAgain,
    { id: "saved", label: "Checked by hand, continue", hint: SAVED_ANSWER_HINT, send: { via: "action", command: "recheck-write" } },
    { id: "not-saved", label: withdrawnFileAgainLabel("UCPath"), hint: "Relay checks the system before filing again.", send: { via: "action", command: "resolve-write-absent" } },
    MARK_READ_BACK_FAILED,
  ] },
  "failed-retryable": { choiceLabel: "Next step", title: "A step failed", recommended: ["retry"], options: [
    { id: "retry", label: "Retry step", hint: "Nothing was written.", send: { via: "action", command: "retry" } },
  ] },
  "failed-after-write": { choiceLabel: "Next step", title: "A step failed after a write", recommended: ["mark-as-failed"], options: [
    { id: "mark-as-failed", label: "Mark as failed", hint: "Files nothing.", send: annotate },
  ] },
  "member-failed": { title: "Member failed", recommended: ["retry"], options: [
    { id: "retry", label: "Retry member", hint: "Other members unchanged.", send: { via: "action", command: "retry" } },
  ] },
  "correct-value": { choiceLabel: "Next step", title: "Correct the value and retry", recommended: ["retry-with-value"], options: [
    { id: "retry-with-value", label: "Retry with this value", send: { via: "start-plan" } },
    { id: "check-again", label: "Check again", hint: "Same value.", send: { via: "action", command: "retry" } },
  ] },
  "workbook-row": { title: "Pick the row to write", recommended: ["confirm"], options: [
    { id: "confirm", label: "Confirm row", send: { via: "action", command: "resolve-workbook-row" } },
  ] },
  "sign-in": { choiceLabel: "Next step", title: "Sign in to continue", recommended: [], projected: false, options: [
    { id: "sign-in-again", label: "Sign in again", hint: "Needs Duo.", send: { via: "command", family: "worker-browser", type: "refresh-browser" } },
    { id: "reopen-browser", label: "Reopen browser", send: { via: "command", family: "worker-browser", type: "reopen-browser" } },
  ] },
  paused: { title: "Run paused", recommended: ["resume"], options: [
    { id: "resume", label: "Resume", send: { via: "row-action", command: "resume" } },
    cancelRun,
  ] },
  stalled: { title: "Run interrupted", recommended: [], options: [] },
  refused: { title: "Request refused", recommended: [], projected: false, options: [] },
  cancelling: { title: "Cancelling", recommended: [], options: [] },
});

export const IDENTITY_REVIEW_TEXT = Object.freeze({
  reason: {
    name: "Form name differs from UCPath.",
    eid: "No matching Employee ID on the form; found by name.",
    "eid-entered": "Using the Employee ID you entered.",
    employment: "Not exactly one active job in UCPath.",
    "name-search": "Name search finds someone else.",
    agreed: "All checks agree.",
  },
  label: { name: "Name", eid: "Employee ID", employment: "Active jobs", "name-search": "Name search" },
  employeeIdLookup: {
    label: "Employee ID lookup",
    reason: "The Employee ID lookup did not confirm this person.",
  },
  origin: {
    "name-resolved": "Name",
    "operator-entered": "Entered ID",
  },
  value: {
    noFormEid: "Not on the form",
    oneActiveJob: "1 active job",
    soleRecord: "1 job, status not shown",
    noActiveJob: "No active job",
    unknownJob: "Unknown job status",
    noMatch: "No match",
  },
  confirm: {
    agreed: "Files the rest of this separation.",
    disagreed: "Files the rest of this separation anyway.",
  },
  unavailable: "Relay cannot show this identity review. Reload, or cancel the run.",
});

export const REFERENCE_CHECK_REVIEW_TEXT = Object.freeze({
  title: "Review reference spreadsheet differences",
  stale: "This review changed. Reload it before answering.",
});

export function parkedWriteRecordId(taskId: string, idempotencyKey: string): string | undefined {
  const declared = PARKED_WRITE_RECORDS[taskId]?.id;
  if (declared === undefined) return undefined;
  const segment = idempotencyKey.split("|")[declared.segment];
  const id = declared.prefix === undefined ? segment : segment?.startsWith(declared.prefix) === true ? segment.slice(declared.prefix.length) : undefined;
  if (id === undefined || id === "") throw new Error(`PARKED_WRITE_KEY_IDENTIFIER_MISSING: ${taskId}`);
  return id;
}
