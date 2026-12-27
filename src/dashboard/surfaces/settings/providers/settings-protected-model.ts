import { sameAuthority } from "../../../app/commands/command-attempt.js";
import type { CommandExecutionScope } from "../../../app/commands/command-executor.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import { commandSaveState, settingsScopeRecoveryState, type SettingsSaveState } from "../editor/settings-attempt-model.js";
import { adoptRetained, codedState, createProtectedSaver, executeProtected, protectedCommand, protectedValue, retainedProtectedAttempt, type ProtectedDraft, type ProtectedInput } from "./settings-protected-save.js";

type Errors = Partial<Record<ProtectedSettingsName, string | undefined>>;
type ProtectedDraftOperation = NonNullable<ProtectedDraft[ProtectedSettingsName]>;

function useProtectedDrafts(input: ProtectedInput, busy: RefObject<boolean>, pending: RefObject<string | undefined>, setSave: (save: SettingsSaveState) => void) {
  const [draft, setDraft] = useState<ProtectedDraft>({});
  const [errors, setErrors] = useState<Errors>({});
  const [failedNames, setFailedNames] = useState<readonly ProtectedSettingsName[]>([]);
  const available = input.document?.protectedSettings;
  const blocked = () => busy.current || pending.current !== undefined;
  const idle = () => setSave({ state: "idle" });
  const mark = (name: ProtectedSettingsName, error?: string): void => {
    setFailedNames(previous => previous.filter(candidate => candidate !== name));
    setErrors(previous => ({ ...previous, [name]: error }));
  };
  const change = (name: ProtectedSettingsName, operation: ProtectedDraftOperation, error?: string): void => {
    mark(name, error);
    setDraft(previous => ({ ...previous, [name]: operation }));
    idle();
  };
  const update = (name: ProtectedSettingsName, raw: string, explicit = false): void => {
    if (!input.editable || blocked() || available?.state !== "available" || !available.rows.some(row => row.name === name)) return;
    let error: string | undefined;
    try { protectedValue(name, raw); } catch { error = "Enter a valid value for this credential."; }
    change(name, explicit ? { kind: "set", raw, explicit: true } : { kind: "set", raw }, error);
  };
  const clear = (name: ProtectedSettingsName): void => {
    if (input.editable && !blocked() && available?.state === "available") change(name, { kind: "clear" });
  };
  const reset = (name: ProtectedSettingsName): void => {
    if (blocked()) return;
    setDraft(previous => { const next = { ...previous }; delete next[name]; return next; });
    mark(name);
    if (Object.keys(draft).every(key => key === name)) idle();
  };
  const discard = (): void => {
    if (blocked()) return;
    setDraft({});
    setErrors({});
    setFailedNames([]);
    idle();
  };
  const clearDraft = (names: readonly string[]): void => {
    setDraft(previous => omitFields(previous, names));
    setErrors(previous => omitFields(previous, names));
    setFailedNames(previous => previous.filter(name => !names.includes(name)));
  };
  const markFailed = (names: readonly ProtectedSettingsName[]): void => {
    if (document.visibilityState === "hidden") return clearDraft(names);
    setFailedNames(previous => [...new Set([...previous, ...names])]);
  };
  return [{ draft, errors, failedNames, dirtyCount: Object.keys(draft).length, update, clear, reset, discard }, clearDraft, markFailed] as const;
}

function omitFields<T extends object>(record: T, names: readonly string[]): T {
  const kept = { ...record };
  for (const name of Object.keys(kept)) if (names.includes(name)) Reflect.deleteProperty(kept, name);
  return kept;
}

function selectedDraft(draft: ProtectedDraft, name?: ProtectedSettingsName): ProtectedDraft {
  if (name !== undefined) {
    const operation = draft[name];
    return operation === undefined ? {} : { [name]: operation };
  }
  return Object.fromEntries(Object.entries(draft).filter(([, operation]) => operation.kind === "clear" || !operation.explicit));
}

function validDraft(draft: ProtectedDraft, errors: Errors): boolean {
  const names = Object.keys(draft);
  return names.length > 0 && !Object.entries(errors).some(([name, error]) => error !== undefined && names.includes(name));
}

function usePencilSave() {
  const [pencilSave, setPencilSave] = useState<"editing" | ProtectedSettingsName>();
  const setExplicitSave = useCallback((open: boolean): void => {
    setPencilSave(previous => open ? "editing" : previous === "editing" ? undefined : previous);
  }, []);
  const open = pencilSave === "editing";
  return [open, open ? undefined : pencilSave, setPencilSave, setExplicitSave] as const;
}

function useProtectedVisit(scope: CommandExecutionScope | undefined, failed: readonly ProtectedSettingsName[], clear: (names: readonly string[]) => void) {
  const live = useRef(true);
  const current = useRef(scope);
  current.current = scope;
  const onVisibility = useEffectEvent(() => {
    if (document.visibilityState === "hidden" && failed.length) clear(failed);
  });
  useEffect(() => {
    live.current = true;
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live.current = false;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return () => live.current && current.current === scope;
}

function useAdoption(scope: CommandExecutionScope | undefined, retained: ReturnType<typeof retainedProtectedAttempt>,
  save: SettingsSaveState, adopt: () => Promise<void>) {
  const request = retained?.request;
  const checking = useRef({ scope, request, busy: false });
  if (checking.current.scope !== scope || checking.current.request !== request) checking.current = { scope, request, busy: false };
  const active = checking.current;
  const verify = () => {
    if (!request || !scope || active !== checking.current || active.busy) return;
    active.busy = true;
    void adopt().finally(() => { active.busy = false; });
  };
  const adopted = useEffectEvent(verify);
  useEffect(() => { adopted(); }, [scope, request]);
  if (save.state !== "unconfirmed" || !retained) return;
  if (!sameAuthority(scope, retained.scope)) return { title: save.message, retry: undefined };
  if (retained.outcome?.kind === "confirmed") return { title: "Could not confirm the save", retry: verify };
}

export function useProtectedSettings(input: ProtectedInput, { pending: discardPending, ref: discardRef }: Readonly<{ pending?: boolean; ref?: RefObject<boolean> }> = {}) {
  const binding = useDashboardCommandBinding();
  const scope = binding?.scope;
  const [save, setSave] = useState<SettingsSaveState>({ state: "idle" });
  const [explicitSave, deferredField, setPencilSave, setExplicitSave] = usePencilSave();
  const [savingNames, setSavingNames] = useState<readonly string[]>([]);
  const pending = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const attemptScope = useRef<CommandExecutionScope | undefined>(undefined);
  const [failures, setFailures] = useState(0);
  const retained = retainedProtectedAttempt(binding);
  pending.current ??= retained?.request.commandId;
  attemptScope.current ??= retained?.scope;
  const available = input.document?.protectedSettings;
  const [drafts, clearDraft, markFailed] = useProtectedDrafts(input, busy, pending, setSave);
  const { draft, errors, failedNames } = drafts;
  const live = useProtectedVisit(scope, failedNames, clearDraft);
  const [publish, settleUnknown, release] = createProtectedSaver(binding, input, [live, pending], [setSave, clearDraft, markFailed]);
  const submit = (name?: ProtectedSettingsName): void => {
    const selected = selectedDraft(draft, name);
    if (discardRef?.current || !validDraft(selected, errors) || busy.current || pending.current !== undefined || available?.state !== "available") return;
    if (name !== undefined) setPencilSave(input.readReady ? undefined : name);
    if (!input.readReady) return;
    if (binding === undefined) { setSave(commandSaveState(undefined)); return; }
    try {
      const command = protectedCommand(binding, available, selected);
      busy.current = true; pending.current = command.commandId; setSave({ state: "saving" }); setSavingNames(Object.keys(command.payload.entries));
      attemptScope.current = binding.scope;
      void executeProtected(binding, command, input, publish).finally(() => { busy.current = false; setSavingNames([]); });
    } catch { setSave(codedState("refused", "PROTECTED_SETTINGS_DRAFT_INVALID")); }
  };
  const autosave = useEffectEvent(() => { if (!explicitSave) submit(deferredField); });
  useEffect(() => {
    if (discardPending || !input.readReady || explicitSave || available?.state !== "available" || save.state !== "idle" || !validDraft(selectedDraft(draft, deferredField), errors)
      || failedNames.some(name => deferredField === undefined ? Object.hasOwn(draft, name) : name === deferredField)) return;
    const timer = window.setTimeout(() => autosave(), 1200);
    return () => window.clearTimeout(timer);
  }, [available, deferredField, discardPending, draft, errors, explicitSave, failedNames, input.readReady, save.state]);
  const visibleSave = pending.current !== undefined && attemptScope.current && !sameAuthority(scope, attemptScope.current) ? settingsScopeRecoveryState() : save;
  const verification = useAdoption(scope, retained, visibleSave, async () => {
    if (!binding || !retained || !live() || pending.current !== retained.request.commandId || (busy.current && attemptScope.current === scope)) return;
    await adoptRetained(binding, retained, settleUnknown, {
      current: () => live() && pending.current === retained.request.commandId, read: input.readCurrent, accept: input.acceptReadback, release,
      unconfirmed: () => { setFailures(count => count + 1);
        setSave(codedState("unconfirmed", "COMMAND_OUTCOME_UNCERTAIN")); },
    });
  });
  return { ...drafts, verification: verification && { ...verification, failures }, save: visibleSave, savingNames,
    locked: !input.editable || save.state === "saving" || pending.current !== undefined, deferredField, explicitSave, setExplicitSave, submit };
}
