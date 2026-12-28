import { useContext, useState, type RefObject } from "react";
import type { ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import { sameAuthority } from "../../../app/commands/command-attempt.js";
import type { CommandExecutionScope } from "../../../app/commands/command-executor.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import type { SettingsSaveState } from "../editor/settings-attempt-model.js";
import { protectedValue, type ProtectedDraft, type ProtectedInput } from "./settings-protected-save.js";

type Errors = Partial<Record<ProtectedSettingsName, string | undefined>>;
type ProtectedDraftOperation = NonNullable<ProtectedDraft[ProtectedSettingsName]>;

export function useProtectedDrafts(input: ProtectedInput, busy: RefObject<boolean>, pending: RefObject<string | undefined>, setSave: (save: SettingsSaveState) => void) {
  const [deferredField, defer] = useState<ProtectedSettingsName>();
  const [draft, setDraft] = useState<ProtectedDraft>({});
  const [errors, setErrors] = useState<Errors>({});
  const [failedNames, setFailedNames] = useState<readonly ProtectedSettingsName[]>([]);
  const available = input.document?.protectedSettings;
  const blocked = () => busy.current || pending.current !== undefined;
  const idle = () => setSave({ state: "idle" });
  const mark = (name: ProtectedSettingsName, error?: string): void => {
    setFailedNames(previous => previous.filter(candidate => candidate !== name));
    setErrors(previous => ({ ...previous, [name]: error }));
    idle();
  };
  const change = (name: ProtectedSettingsName, operation: ProtectedDraftOperation, error?: string): void => {
    mark(name, error);
    setDraft(previous => ({ ...previous, [name]: operation }));
  };
  const update = (name: ProtectedSettingsName, raw: string, explicit = false): void => {
    if (deferredField || !input.editable || blocked() || available?.state !== "available" || !available.rows.some(row => row.name === name)) return;
    let error: string | undefined;
    try { protectedValue(name, raw); } catch { error = "Enter a valid value for this credential."; }
    change(name, explicit ? { kind: "set", raw, explicit: true } : { kind: "set", raw }, error);
  };
  const clear = (name: ProtectedSettingsName): void => {
    if (!deferredField && input.editable && !blocked() && available?.state === "available") change(name, { kind: "clear" });
  };
  const reset = (name: ProtectedSettingsName): void => {
    if (blocked()) return;
    clearDraft([name]);
    if (Object.keys(draft).every(key => key === name)) idle();
  };
  const discard = (): void => {
    if (blocked()) return;
    clearDraft(Object.keys(draft));
    idle();
  };
  const clearDraft = (names: readonly string[]): void => {
    if (deferredField && names.includes(deferredField)) defer(undefined);
    setDraft(previous => omitFields(previous, names));
    setErrors(previous => omitFields(previous, names));
    setFailedNames(previous => previous.filter(name => !names.includes(name)));
  };
  const markFailed = (names: readonly ProtectedSettingsName[]): void => {
    if (document.visibilityState === "hidden") return clearDraft(names);
    setFailedNames(previous => [...new Set([...previous, ...names])]);
  };
  return [{ draft, errors, failedNames, dirtyCount: Object.keys(draft).length, update, clear, reset, discard }, clearDraft, markFailed, deferredField, defer, mark] as const;
}

function omitFields<T extends object>(record: T, names: readonly string[]): T {
  const kept = { ...record };
  for (const name of Object.keys(kept)) if (names.includes(name)) Reflect.deleteProperty(kept, name);
  return kept;
}

export function selectedDraft(draft: ProtectedDraft, name?: ProtectedSettingsName): ProtectedDraft {
  if (name !== undefined) {
    const operation = draft[name];
    return operation === undefined ? {} : { [name]: operation };
  }
  return Object.fromEntries(Object.entries(draft).filter(([, operation]) => operation.kind === "clear" || !operation.explicit));
}

export function validDraft(draft: ProtectedDraft, errors: Errors): boolean {
  const names = Object.keys(draft);
  return names.length > 0 && !Object.entries(errors).some(([name, error]) => error !== undefined && names.includes(name));
}

function useDraftOwner(input: ProtectedInput, scope: CommandExecutionScope | undefined, draft: ProtectedDraft, clear: (names: readonly string[]) => void) {
  const session = scope?.settingsOwner;
  const owner = [scope?.client, scope?.actorId, session?.profileId, session?.epoch ?? scope?.authority, session?.descriptorHash, input.actorId, input.descriptorFingerprint];
  const [previous, setPrevious] = useState(owner);
  if (owner.every((value, index) => value === previous[index])) return;
  setPrevious(owner);
  if (Object.keys(draft).length) clear(Object.keys(draft));
}

export function usePencilSave(input: ProtectedInput, scope: CommandExecutionScope | undefined, draft: ProtectedDraft, clear: (names: readonly string[]) => void) {
  const installed = useContext(DashboardAccessContext) === "installed";
  const [editing, setEditing] = useState(false);
  const current = installed && scope?.actorId === input.actorId && scope.readOnlyReason === undefined && input.document?.protectedSettings.state === "available" ? scope : undefined;
  const [owner, setOwner] = useState(current);
  useDraftOwner(input, scope, draft, clear);
  if (owner !== current && !(owner && sameAuthority(current, owner))) {
    setOwner(current);
    setEditing(false);
    const names = Object.entries(draft).filter(([, op]) => op.kind === "set" && op.explicit).map(([name]) => name);
    if (names.length) clear(names);
  }
  return [editing, setEditing, current === undefined] as const;
}
