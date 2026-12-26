import { deriveSettingsPatchFingerprint } from "../../../../models/config/settings.js";
import { SettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { ordinaryReadbackConfirms, patchFromSettingsDraft, type SettingsDraft } from "./settings-draft-model.js";
import type { EditableSettingsLeafWire, EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { checkedSettingsResult, commandSaveState, ordinaryReadbackState, type OrdinarySettingsAttempt } from "./settings-attempt-model.js";

export function ordinaryCommand(binding: DashboardCommandBinding, document: EditableSettingsWire, leaves: readonly EditableSettingsLeafWire[], draft: SettingsDraft): OrdinarySettingsAttempt {
  const patch = patchFromSettingsDraft(leaves, draft);
  return deepFreeze(SettingsCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId,
    source: "settings-surface", family: "settings", type: "apply-settings",
    target: { expectedRevision: document.revision }, payload: { settingsSchemaHash: document.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }));
}

export type EditorPorts = readonly [
  isLive: () => boolean,
  accept: (document: EditableSettingsWire, clearProblem?: boolean) => void,
  refresh: (publish?: boolean, signal?: AbortSignal) => Promise<EditableSettingsWire>,
  keepProtected: (document: EditableSettingsWire) => EditableSettingsWire,
  rowAt: (revision: number) => Promise<EditableSettingsWire>,
  acceptHeldRow: () => void,
];
type SaveSettlers = readonly [
  settle: (document: EditableSettingsWire) => void, saved: (replayed: boolean, document: EditableSettingsWire | undefined) => void,
  failed: (held?: boolean, unknown?: boolean) => void, checking: () => void,
];

const saves = new WeakMap<object, Promise<unknown>>();

export async function orderedSave<T>(owner: object, run: () => Promise<T>): Promise<T> {
  const previous = saves.get(owner);
  const next = previous ? previous.then(run, run) : run();
  saves.set(owner, next);
  try { return await next; } finally {
    if (saves.get(owner) === next) saves.delete(owner);
  }
}

export async function runOrdinarySave(
  { executor, scope, feedback }: DashboardCommandBinding,
  command: OrdinarySettingsAttempt,
  [isLive, accept, refresh, keepProtected, rowAt, acceptHeldRow]: EditorPorts,
  [settle, saved, failed, checking]: SaveSettlers,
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
    if (!isLive()) return;
    acceptHeldRow();
    return failed(true, true);
  }
  if (isLive()) checking();
  const served = await readBack<EditableSettingsWire | undefined>(signal => executor.isCurrentAuthority(scope) ? refresh(false, signal) : Promise.resolve(undefined),
    document => document === undefined || confirms(document));
  if (!executor.isCurrentAuthority(scope)) return;
  const landed = served !== undefined && confirms(served);
  executor.resolve(command.commandId, landed, scope);
  if (!isLive()) return;
  if (!landed) return failed(false, served === undefined);
  accept(served);
  settle(served);
}
