import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { checkedSettingsResult, commandSaveState, ordinaryReadbackState, type OrdinarySettingsAttempt } from "./settings-attempt-model.js";
import { ordinaryReadbackConfirms } from "./settings-draft-model.js";

export type EditorPorts = readonly [
  isLive: () => boolean,
  accept: (document: EditableSettingsWire, clearProblem?: boolean) => void,
  refresh: (publish?: boolean, signal?: AbortSignal) => Promise<EditableSettingsWire>,
  keepProtected: (document: EditableSettingsWire) => EditableSettingsWire,
  rowAt: (revision: number) => Promise<EditableSettingsWire>,
  acceptHeldRow: () => void,
];
type SaveSettlers = readonly [settle: () => void, saved: (replayed: boolean, document: EditableSettingsWire | undefined) => void, failed: (held?: boolean) => void];

export async function runOrdinarySave(
  { executor, scope, feedback }: DashboardCommandBinding,
  command: OrdinarySettingsAttempt,
  [isLive, accept, refresh, keepProtected, rowAt, acceptHeldRow]: EditorPorts,
  [settle, saved, failed]: SaveSettlers,
): Promise<void> {
  let read: EditableSettingsWire | undefined;
  let joinFailure: unknown;
  const confirms = (document: EditableSettingsWire) => ordinaryReadbackConfirms(document, command.payload.patch);
  const outcome = await executor.execute(command, { scope,
    readback: async (_request, reply) => {
      const result = checkedSettingsResult(command, reply);
      if ((result.state !== "applied" && result.state !== "already-applied") || result.settingsRevision === undefined) throw new Error("settings-result-unconfirmed");
      try { read = keepProtected(await rowAt(result.settingsRevision)); }
      catch (error) {
        joinFailure = error;
        throw error;
      }
      const readback = ordinaryReadbackState(command, result, read);
      return { state: readback === "confirmed" ? "matched" : readback === "superseded" ? "conflict" : "mismatch", evidence: read };
    },
    publish: published => {
      if (!isLive()) return;
      feedback(published);
      if (read !== undefined) accept(read = keepProtected(read));
      const next = commandSaveState(published);
      if (next.state === "applied") saved(next.replayed, read);
      else if (next.state !== "unconfirmed") failed(read !== undefined);
    } });
  if (commandSaveState(outcome).state !== "unconfirmed") return;
  if (joinFailure !== undefined) {
    executor.resolve(command.commandId, false, scope);
    if (isLive()) {
      acceptHeldRow();
      failed(true);
    }
    return;
  }
  const served = await readBack<EditableSettingsWire | undefined>(signal => executor.isCurrentAuthority(scope) ? refresh(false, signal) : Promise.resolve(undefined),
    document => document === undefined || confirms(document));
  if (!executor.isCurrentAuthority(scope)) return;
  const landed = served !== undefined && confirms(served);
  executor.resolve(command.commandId, landed, scope);
  if (!isLive()) return;
  if (landed) {
    accept(served);
    settle();
  }
  else failed();
}
