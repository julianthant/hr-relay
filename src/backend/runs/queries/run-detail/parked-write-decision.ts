import { contactDifferenceMessage } from "../../../../rules/ucpath/contact-differences.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import type { DecisionInputWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { BATCH_STOPPED_HINT, PARKED_WRITE_RECORDS, SAVED_STAYS_PARKED_HINT, withdrawnFileAgainLabel, type ParkedWriteRecord } from "../../decisions/decision-catalog.js";
import { SERVICENOW_TICKET_PATTERN } from "../../../../rules/identity/ids.js";
import { InquiryTargetSchema } from "../../../../models/systems/servicenow/inquiry.js";
import { projectDecision } from "../../decisions/project-decision.js";
import { earlierSaveContext, type EarlierSave } from "./failure-retry.js";

export const READ_BACK_CHECK_KEY = "read-back-check-again";
export const SAVED_ANSWER_KEY = "confirm-write-saved";

function savedChoiceHint(action: ActionDescriptorWire | undefined, record: ParkedWriteRecord | undefined, hasTransactionId: boolean) {
  if (action?.detail === SAVED_STAYS_PARKED_HINT || record?.savedStaysParked === true) return { hint: SAVED_STAYS_PARKED_HINT };
  return hasTransactionId ? { hint: "Relay verifies this number first." } : {};
}

type ParkedDecisionInput = Readonly<{ taskId: string; parkedCode: string; readBack: boolean; acceptsTransactionId: boolean;
  input?: unknown; message?: string; cancelled?: boolean; recordId?: string; system?: string; batchStopped?: boolean; earlierSave?: EarlierSave }>;

function findCommand(actions: readonly ActionDescriptorWire[], command: string) {
  return actions.find(action => action.kind === "command" && action.command === command);
}

function sending(id: string, action: ActionDescriptorWire | undefined, text: Readonly<{ label?: string; hint?: string }>, input?: DecisionInputWire) {
  return action === undefined ? []
    : [{ id, send: { via: "action" as const, actionKey: action.key }, ...text, ...(input === undefined ? {} : { input }),
      ...(action.kind === "command" && action.confirm !== undefined ? { confirm: action.confirm } : {}) }];
}

function inquiryDecision(parked: ParkedDecisionInput, actions: readonly ActionDescriptorWire[]): RunDecisionWire {
  const fileName = parked.input === undefined ? "the reviewed PDF" : InquiryTargetSchema.pick({ fileName: true }).strip().parse(parked.input).fileName;
  return projectDecision(parked.parkedCode === "unknown" ? "write-unknown" : "write-parked", [
    ...sending("saved", actions.find(action => action.key === SAVED_ANSWER_KEY), { label: "The ticket and PDF are there", hint: "Records your check. Relay cannot verify the ticket." },
      { kind: "text", label: "ServiceNow ticket number", placeholder: "HRC0000001", pattern: SERVICENOW_TICKET_PATTERN.source }),
    ...sending("mark-as-failed", findCommand(actions, "fail-read-back"), { label: "The ticket or PDF is missing or wrong", hint: "Ends the run. File the inquiry by hand." }),
  ], { title: "Check the ticket in ServiceNow", recommend: null,
    context: `Find HDH New Hire Oaths and open ${fileName}. Check that it matches the approved document. Relay will not submit again.` });
}

export function parkedWriteDecision(parked: ParkedDecisionInput, actions: readonly ActionDescriptorWire[]): RunDecisionWire {
  if (parked.taskId === "servicenow/submit-inquiry") return inquiryDecision(parked, actions);
  const find = (command: string) => findCommand(actions, command);
  const saved = actions.find(action => action.key === SAVED_ANSWER_KEY);
  const record = PARKED_WRITE_RECORDS[parked.taskId];
  const details = (readBack: boolean) => {
    const text: { title?: string; context?: string } = record === undefined ? {} : parkedWriteText(record, readBack, parked.recordId);
    const difference = contactDifferenceMessage(parked.taskId, parked.message ?? "");
    if (difference !== undefined) text.context = difference;
    return withEarlierSave(parked.cancelled ? { ...text, context: ["Save unclear", text.context].filter(Boolean).join(". ") } : text, parked.earlierSave);
  };
  const pattern = parked.taskId === "ucpath/create-termination" ? "^T\\d{6,}$" : "^T\\d+$";
  const transaction = parked.acceptsTransactionId ? { kind: "text" as const, label: "Transaction number", placeholder: "T00000000", pattern } : undefined;
  const savedHint = savedChoiceHint(saved, record, transaction !== undefined);
  const staysParked = savedHint.hint === SAVED_STAYS_PARKED_HINT;
  const check = find("check-parked-write");
  const notSaved = (label: string | undefined) => sending("not-saved", find("resolve-write-absent"),
    parked.cancelled === true ? { label: "Not saved", hint: "Checks again without submitting." }
      : parked.batchStopped === true ? { label: "Not saved", hint: BATCH_STOPPED_HINT } : label === undefined ? {} : { label });
  if (parked.readBack) {
    const system = record?.system ?? parked.system;
    return projectDecision("read-back-failed", [
      ...sending("check-again", check ?? actions.find(action => action.key === READ_BACK_CHECK_KEY), {}),
      ...sending("saved", saved, staysParked ? { label: "Saved", ...savedHint } : savedHint, transaction),
      ...notSaved(system === undefined ? undefined : withdrawnFileAgainLabel(system)),
      ...sending("mark-as-failed", find("fail-read-back"), {}),
    ], details(true));
  }
  return projectDecision(parked.parkedCode === "unknown" ? "write-unknown" : "write-parked", [
    ...sending("check-again", check, {}),
    ...sending("saved", saved, {
      ...(record === undefined ? {} : { label: `Saved in ${record.system}` }),
      ...savedHint,
    }, transaction),
    ...notSaved(record === undefined ? undefined : `Not saved, ${record.again}`),
    ...sending("mark-as-failed", find("fail-read-back"), {}),
  ], { ...details(false),
    ...(staysParked ? { recommend: check === undefined ? null : "check-again" } : {}) });
}

function withEarlierSave(text: Readonly<{ title?: string; context?: string }>, earlier: EarlierSave | undefined) {
  if (earlier === undefined) return text;
  const context = [text.context, earlierSaveContext(earlier, { writeState: "not-attempted" })].filter(part => part !== undefined).join(" ");
  return { ...text, context, earlierRun: earlier.run };
}

function parkedWriteText(record: ParkedWriteRecord, readBack: boolean, recordId: string | undefined) {
  const where = recordId === undefined || record.id === undefined ? `${record.check} in ${record.system}` : record.id.where(recordId);
  return readBack
    ? { title: `${record.record[0]?.toUpperCase() ?? ""}${record.record.slice(1)} saved, but the read-back failed`,
      context: `${record.system} accepted the ${record.act.toLowerCase()}; status unreadable. Check ${where}.` }
    : { title: `Did the ${record.record} save in ${record.system}?`, context: record.context ?? `${record.act} did not confirm. Check ${where}.` };
}
