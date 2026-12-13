import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import type { DecisionInputWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { PARKED_WRITE_RECORDS, withdrawnFileAgainLabel, type ParkedWriteRecord } from "../../decisions/decision-catalog.js";
import { projectDecision } from "../../decisions/project-decision.js";

export const READ_BACK_CHECK_KEY = "read-back-check-again";

export function parkedWriteDecision(parked: Readonly<{ taskId: string; parkedCode: string; readBack: boolean; acceptsTransactionId: boolean; recordId?: string; system?: string }>,
  actions: readonly ActionDescriptorWire[]): RunDecisionWire {
  const find = (command: string) => actions.find(action => action.kind === "command" && action.command === command);
  const sending = (id: string, action: ActionDescriptorWire | undefined, text: Readonly<{ label?: string; hint?: string }>, input?: DecisionInputWire) => action === undefined ? []
    : [{ id, send: { via: "action" as const, actionKey: action.key }, ...text, ...(input === undefined ? {} : { input }),
      ...(action.kind === "command" && action.confirm !== undefined ? { confirm: action.confirm } : {}) }];
  const record = PARKED_WRITE_RECORDS[parked.taskId];
  const transaction = parked.acceptsTransactionId ? { kind: "text" as const, label: "Transaction number", placeholder: "T00000000", pattern: "^T\\d+$" } : undefined;
  if (parked.readBack) {
    const system = record?.system ?? parked.system;
    const saved = actions.find(action => action.kind === "command" && action.command === "recheck-write" && action.key !== READ_BACK_CHECK_KEY);
    return projectDecision("read-back-failed", [
      ...sending("check-again", find("check-parked-write") ?? actions.find(action => action.key === READ_BACK_CHECK_KEY), {}),
      ...sending("saved", saved, transaction === undefined ? {} : { hint: "Relay verifies this number first." }, transaction),
      ...sending("not-saved", find("resolve-write-absent"), system === undefined ? {} : { label: withdrawnFileAgainLabel(system) }),
      ...sending("mark-as-failed", find("fail-read-back"), {}),
    ], record === undefined ? {} : parkedWriteText(record, true, parked.recordId));
  }
  return projectDecision(parked.parkedCode === "unknown" ? "write-unknown" : "write-parked", [
    ...sending("check-again", find("check-parked-write"), {}),
    ...sending("saved", find("recheck-write"), {
      ...(record === undefined ? {} : { label: `Saved in ${record.system}`,
        ...(transaction === undefined ? {} : { hint: "Relay verifies this number first." }) }),
    }, transaction),
    ...sending("not-saved", find("resolve-write-absent"), record === undefined ? {} : { label: `Not saved, ${record.again}` }),
  ], record === undefined ? {} : parkedWriteText(record, false, parked.recordId));
}

function parkedWriteText(record: ParkedWriteRecord, readBack: boolean, recordId: string | undefined) {
  const where = recordId === undefined || record.id === undefined ? `${record.check} in ${record.system}` : record.id.where(recordId);
  return readBack
    ? { title: `${record.record[0]?.toUpperCase() ?? ""}${record.record.slice(1)} saved, but the read-back failed`,
      context: `${record.system} accepted the ${record.act.toLowerCase()}; status unreadable. Check ${where}.` }
    : { title: `Did the ${record.record} save in ${record.system}?`, context: `${record.act} did not confirm. Check ${where}.` };
}
