import { PROTECTED_SETTINGS_SET_MARKER, ProtectedSettingsNameSchema, ProtectedSettingsPatchSchema } from "../../../models/config/protected-settings.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { sameAuthority, sameScope, type Attempt } from "./command-attempt.js";
import type { CommandExecutionScope, RetainedCommandAttempt } from "./command-executor.js";

export function sameProtectedOwner(original: CommandExecutionScope, current: CommandExecutionScope): boolean {
  const owner = original.settingsOwner;
  const next = current.settingsOwner;
  return owner !== undefined && next !== undefined && owner.profileId === next.profileId && owner.descriptorHash === next.descriptorHash
    && original.client === current.client && original.actorId === current.actorId && current.readOnlyReason === undefined;
}

export function protectedOwnerProof({ request, outcome }: Pick<RetainedCommandAttempt, "request" | "outcome">,
  document: EditableSettingsWire): boolean | undefined {
  if (request.family !== "settings" || request.type !== "apply-protected-settings" || outcome?.kind !== "uncertain" || outcome.reply !== undefined) return;
  const served = document.protectedSettings;
  if (served.state !== "available" || served.protectedSchemaHash !== request.payload.protectedSchemaHash
    || served.readback.revision !== request.target.expectedRevision + 1) return;
  const patch = ProtectedSettingsPatchSchema.safeParse(request.payload.entries);
  if (!patch.success) return;
  const entries = Object.entries(patch.data);
  if (!entries.length || entries.some(([, operation]) => !operation || "set" in operation && operation.set === PROTECTED_SETTINGS_SET_MARKER)) return;
  return entries.every(([name, operation]) => {
    const entry = served.entries[ProtectedSettingsNameSchema.parse(name)];
    return operation !== undefined && ("clear" in operation ? entry === undefined : entry?.value === operation.set);
  });
}

export function protectedResolution(attempt: Attempt, current: CommandExecutionScope | undefined, scope: CommandExecutionScope,
  { landed, proof }: { landed: boolean; proof: EditableSettingsWire | undefined }): boolean {
  if (!current || !sameScope(current, scope)) return false;
  if (sameAuthority(attempt.scope, current)) return true;
  return proof !== undefined && sameProtectedOwner(attempt.scope, current) && protectedOwnerProof(attempt, proof) === landed;
}
