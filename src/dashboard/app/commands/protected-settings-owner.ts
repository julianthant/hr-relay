import { ProtectedSettingsNameSchema, ProtectedSettingsReadbackSchema, PROTECTED_SETTINGS_SET_MARKER } from "../../../models/config/protected-settings.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../rules/commands/commands.js";
import { protectedReadbackConfirms } from "../../surfaces/settings/editor/settings-attempt-model.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { sameAuthority, sameScope, type Attempt } from "./command-attempt.js";
import type { CommandExecutionScope, RetainedCommandAttempt } from "./command-executor.js";

export function sameProtectedOwner(original: CommandExecutionScope, current: CommandExecutionScope): boolean {
  const owner = original.settingsOwner;
  const next = current.settingsOwner;
  return owner !== undefined && next !== undefined && owner.profileId === next.profileId && owner.epoch === next.epoch && owner.descriptorHash === next.descriptorHash
    && original.client === current.client && original.actorId === current.actorId && current.readOnlyReason === undefined;
}

type ProofAttempt = Pick<RetainedCommandAttempt, "request" | "outcome">;

function appliedReply({ request, outcome }: ProofAttempt) {
  const result = outcome?.reply;
  if (!result || !("state" in result) || (result.state !== "applied" && result.state !== "already-applied")) return;
  if (result.commandId !== request.commandId || outcome?.commandId !== request.commandId) return;
  return result;
}

export function protectedReceipt(attempt: ProofAttempt) {
  const result = appliedReply(attempt);
  if (!result) return;
  const command = ProtectedSettingsCommandRequestSchema.safeParse(attempt.request);
  if (!command.success) return;
  const target = result.affectedTargets[0];
  if (target?.family !== "protected-settings" || target.revision !== command.data.target.expectedRevision + 1) return;
  if (!ProtectedSettingsReadbackSchema.safeParse({ revision: result.revision, entries: result.entries }).success) return;
  const entries = Object.values(command.data.payload.entries);
  if (!entries.length || entries.some(operation => !operation || "set" in operation && operation.set === PROTECTED_SETTINGS_SET_MARKER)) return;
  return result;
}

export function protectedOwnerProof(attempt: ProofAttempt, document: EditableSettingsWire): boolean {
  const result = protectedReceipt(attempt);
  const served = document.protectedSettings;
  if (!result || served.state !== "available") return false;
  const command = ProtectedSettingsCommandRequestSchema.parse(attempt.request);
  if (served.protectedSchemaHash !== command.payload.protectedSchemaHash || !protectedReadbackConfirms(command, result, document)) return false;
  return Object.entries(command.payload.entries).every(([name, operation]) => {
    const entry = served.entries[ProtectedSettingsNameSchema.parse(name)];
    return operation !== undefined && ("clear" in operation ? entry === undefined : entry?.value === operation.set);
  });
}

export function protectedResolution(attempt: Attempt, current: CommandExecutionScope | undefined, scope: CommandExecutionScope,
  { landed, proof }: { landed: boolean; proof: EditableSettingsWire | undefined }): boolean {
  if (!current || !sameScope(current, scope) || current.readOnlyReason !== undefined || !landed || !proof) return false;
  const owner = attempt.scope.settingsOwner ? sameProtectedOwner(attempt.scope, current) : sameAuthority(attempt.scope, current);
  return owner && protectedOwnerProof(attempt, proof);
}
