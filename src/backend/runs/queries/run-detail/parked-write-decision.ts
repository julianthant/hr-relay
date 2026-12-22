import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import type { DecisionInputWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { BATCH_STOPPED_HINT, PARKED_WRITE_RECORDS, SAVED_STAYS_PARKED_HINT, withdrawnFileAgainLabel, type ParkedWriteRecord } from "../../decisions/decision-catalog.js";
import { projectDecision } from "../../decisions/project-decision.js";

export const READ_BACK_CHECK_KEY = "read-back-check-again";
export const SAVED_ANSWER_KEY = "confirm-write-saved";

function savedChoiceHint(action: ActionDescriptorWire | undefined, record: ParkedWriteRecord | undefined, hasTransactionId: boolean) {
  if (action?.detail === SAVED_STAYS_PARKED_HINT || record?.savedStaysParked === true) return { hint: SAVED_STAYS_PARKED_HINT };
  return hasTransactionId ? { hint: "Relay verifies this number first." } : {};
}

export function parkedWriteDecision(parked: Readonly<{ taskId: string; parkedCode: string; readBack: boolean; acceptsTransactionId: boolean;
  recordId?: string; system?: string; batchStopped?: boolean }>,
  actions: readonly ActionDescriptorWire[]): RunDecisionWire {
  const find = (command: string) => actions.find(action => action.kind === "command" && action.command === command);
  const sending = (id: string, action: ActionDescriptorWire | undefined, text: Readonly<{ label?: string; hint?: string }>, input?: DecisionInputWire) => action === undefined ? []
    : [{ id, send: { via: "action" as const, actionKey: action.key }, ...text, ...(input === undefined ? {} : { input }),
      ...(action.kind === "command" && action.confirm !== undefined ? { confirm: action.confirm } : {}) }];
  const saved = actions.find(action => action.key === SAVED_ANSWER_KEY);
  const record = PARKED_WRITE_RECORDS[parked.taskId];
  const transaction = parked.acceptsTransactionId ? { kind: "text" as const, label: "Transaction number", placeholder: "T00000000", pattern: "^T\\d+$" } : undefined;
  const savedHint = savedChoiceHint(saved, record, transaction !== undefined);
  const staysParked = savedHint.hint === SAVED_STAYS_PARKED_HINT;
  const check = find("check-parked-write");
  const notSaved = (label: string | undefined) => sending("not-saved", find("resolve-write-absent"),
    parked.batchStopped === true ? { label: "Not saved", hint: BATCH_STOPPED_HINT } : label === undefined ? {} : { label });
  if (parked.readBack) {
    const system = record?.system ?? parked.system;
    return projectDecision("read-back-failed", [
      ...sending("check-again", check ?? actions.find(action => action.key === READ_BACK_CHECK_KEY), {}),
      ...sending("saved", saved, staysParked ? { label: "Saved", ...savedHint } : savedHint, transaction),
      ...notSaved(system === undefined ? undefined : withdrawnFileAgainLabel(system)),
      ...sending("mark-as-failed", find("fail-read-back"), {}),
    ], record === undefined ? {} : parkedWriteText(record, true, parked.recordId));
  }
  return projectDecision(parked.parkedCode === "unknown" ? "write-unknown" : "write-parked", [
    ...sending("check-again", check, {}),
    ...sending("saved", saved, {
      ...(record === undefined ? {} : { label: `Saved in ${record.system}` }),
      ...savedHint,
    }, transaction),
    ...notSaved(record === undefined ? undefined : `Not saved, ${record.again}`),
    ...sending("mark-as-failed", find("fail-read-back"), {}),
  ], { ...(record === undefined ? {} : parkedWriteText(record, false, parked.recordId)),
    ...(staysParked ? { recommend: check === undefined ? null : "check-again" } : {}) });
}

function parkedWriteText(record: ParkedWriteRecord, readBack: boolean, recordId: string | undefined) {
  const where = recordId === undefined || record.id === undefined ? `${record.check} in ${record.system}` : record.id.where(recordId);
  return readBack
    ? { title: `${record.record[0]?.toUpperCase() ?? ""}${record.record.slice(1)} saved, but the read-back failed`,
      context: `${record.system} accepted the ${record.act.toLowerCase()}; status unreadable. Check ${where}.` }
    : { title: `Did the ${record.record} save in ${record.system}?`, context: `${record.act} did not confirm. Check ${where}.` };
}
