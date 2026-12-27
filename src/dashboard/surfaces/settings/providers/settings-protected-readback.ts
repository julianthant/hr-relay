import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { RetainedCommandAttempt as Retained } from "../../../app/commands/command-executor.js";
import { attemptUnresolved } from "../../../app/commands/command-outcome.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { PROTECTED_SETTINGS_SET_MARKER, type ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import type { ProtectedSettingsAttempt } from "../editor/settings-attempt-model.js";
import type { ProtectedInput } from "./settings-protected-save.js";

type ReadbackEntry = { readonly set: unknown } | { readonly clear: true } | undefined;
export type ProtectedReadbackAttempt = Pick<ProtectedSettingsAttempt, "commandId" | "target"> & { readonly payload: { readonly entries: Readonly<Record<string, ReadbackEntry>> } };

export function protectedSaveLanded(attempt: ProtectedReadbackAttempt, document: EditableSettingsWire | undefined): boolean {
  const served = document?.protectedSettings.state === "available" ? document.protectedSettings : undefined;
  if (served === undefined || served.readback.revision <= attempt.target.expectedRevision) return false;
  const entries = Object.entries(attempt.payload.entries);
  return entries.length > 0 && entries.every(([name, operation]) => {
    const entry = served.entries[name as ProtectedSettingsName];
    if (operation === undefined) return false;
    return "clear" in operation ? entry === undefined : operation.set !== PROTECTED_SETTINGS_SET_MARKER && entry?.value === operation.set;
  });
}

type Recovery = { request: Retained["request"]; scope: DashboardCommandBinding["scope"]; read: Promise<EditableSettingsWire | undefined> };
const recoveries = new WeakMap<Retained["request"], Recovery>();
export function protectedRecovery(binding: DashboardCommandBinding, attempt: ProtectedReadbackAttempt, read: ProtectedInput["readCurrent"]) {
  const { executor } = binding;
  const retained = executor.retainedAttempts().find(item => item.request.commandId === attempt.commandId);
  if (!retained || !attemptUnresolved(retained) || !executor.isCurrentAuthority(retained.scope)) return;
  const active = recoveries.get(retained.request);
  if (active?.scope === binding.scope) return active;
  const current = () => recoveries.get(retained.request)?.scope === binding.scope && executor.isCurrentAuthority(retained.scope)
    && executor.retainedAttempts().some(item => item.request === retained.request && attemptUnresolved(item));
  const recovery: Recovery["read"] = readBack<EditableSettingsWire | undefined>(
    signal => current() ? read(signal) : Promise.resolve(undefined),
    document => document === undefined || protectedSaveLanded(attempt, document),
  ).finally(() => { if (recoveries.get(retained.request)?.read === recovery) recoveries.delete(retained.request); });
  const entry = { request: retained.request, scope: binding.scope, read: recovery };
  recoveries.set(retained.request, entry);
  return entry;
}
