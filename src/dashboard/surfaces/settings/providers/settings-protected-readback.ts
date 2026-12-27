import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import type { RetainedCommandAttempt as Retained } from "../../../app/commands/command-executor.js";
import { attemptUnresolved } from "../../../app/commands/command-outcome.js";
import { readBack } from "../../../app/commands/command-readback.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import type { ProtectedSettingsAttempt } from "../editor/settings-attempt-model.js";
import type { ProtectedInput } from "./settings-protected-save.js";

export type ProtectedReadbackAttempt = Pick<ProtectedSettingsAttempt, "commandId">;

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
    undefined, [0],
  ).finally(() => { if (recoveries.get(retained.request)?.read === recovery) recoveries.delete(retained.request); });
  const entry = { request: retained.request, scope: binding.scope, read: recovery };
  recoveries.set(retained.request, entry);
  return entry;
}
