import type { CommandExecutionScope } from "../../../app/commands/command-executor.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import { commandSaveState, settingsScopeRecoveryState, type ProtectedSettingsAttempt, type SettingsSaveState } from "../editor/settings-attempt-model.js";
import { adoptRetained, codedState, createProtectedSaver, executeProtected, protectedCommand, protectedValue, retainedProtectedAttempt, type ProtectedDraft, type ProtectedInput } from "./settings-protected-save.js";

type Errors = Partial<Record<ProtectedSettingsName, string | undefined>>;
type ProtectedDraftOperation = NonNullable<ProtectedDraft[ProtectedSettingsName]>;

function useProtectedDrafts(input: ProtectedInput, busy: RefObject<boolean>, pending: RefObject<string | undefined>, setSave: (save: SettingsSaveState) => void) {
  const [draft, setDraft] = useState<ProtectedDraft>({});
  const [errors, setErrors] = useState<Errors>({});
  const [failedNames, setFailedNames] = useState<readonly string[]>([]);
  const available = input.document?.protectedSettings;
  const blocked = () => busy.current || pending.current !== undefined;
  const idle = () => setSave({ state: "idle" });
  const clearDraft = (): void => { setDraft({}); setErrors({}); };
  const mark = (name: ProtectedSettingsName, error?: string): void => {
    setFailedNames(previous => previous.filter(candidate => candidate !== name));
    setErrors(previous => ({ ...previous, [name]: error }));
  };
  const change = (name: ProtectedSettingsName, operation: ProtectedDraftOperation, error?: string): void => {
    mark(name, error);
    setDraft(previous => ({ ...previous, [name]: operation }));
    idle();
  };
  const update = (name: ProtectedSettingsName, raw: string): void => {
    if (!input.editable || blocked() || available?.state !== "available" || !available.rows.some(row => row.name === name)) return;
    let error: string | undefined;
    try { protectedValue(name, raw); } catch { error = "Enter a valid value for this credential."; }
    change(name, { kind: "set", raw }, error);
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
    if (busy.current) return;
    pending.current = undefined;
    clearDraft();
    setFailedNames([]);
    idle();
  };
  return [{ draft, errors, failedNames, dirtyCount: Object.keys(draft).length, update, clear, reset, discard }, clearDraft, setFailedNames] as const;
}

export function useProtectedSettings(input: ProtectedInput, discard?: Readonly<{ pending: boolean; ref: RefObject<boolean> }>) {
  const binding = useDashboardCommandBinding();
  const scope = binding?.scope;
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const [save, setSave] = useState<SettingsSaveState>({ state: "idle" });
  const [explicitSave, setExplicitSave] = useState(false);
  const [savingNames, setSavingNames] = useState<readonly string[]>([]);
  const pending = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const attemptScope = useRef<CommandExecutionScope | undefined>(undefined);
  const readingBack = useRef<string | undefined>(undefined);
  const retained = retainedProtectedAttempt(binding);
  pending.current ??= retained?.request.commandId;
  attemptScope.current ??= retained?.scope;
  const available = input.document?.protectedSettings;
  const [drafts, clearDraft, setFailedNames] = useProtectedDrafts(input, busy, pending, setSave);
  const { draft, errors, failedNames, dirtyCount } = drafts;
  const [publish, settleUnknown, release] = createProtectedSaver(binding, input, [live, pending, readingBack], [setSave, clearDraft, setFailedNames]);
  const perform = async (command: ProtectedSettingsAttempt): Promise<void> => {
    if (busy.current || binding === undefined) return;
    busy.current = true; pending.current = command.commandId; setSave({ state: "saving" }); setSavingNames(Object.keys(command.payload.entries));
    attemptScope.current = binding.scope;
    try { await executeProtected(binding, command, input, publish); }
    finally { busy.current = false; setSavingNames([]); }
  };
  const ready = input.readReady && dirtyCount > 0 && Object.values(errors).every(error => error === undefined);
  const submit = (): void => {
    if (discard?.ref.current || !ready || busy.current || pending.current !== undefined || available?.state !== "available") return;
    if (binding === undefined) { setSave(commandSaveState(undefined)); return; }
    try { void perform(protectedCommand(binding, available, draft)); } catch { setSave(codedState("refused", "PROTECTED_SETTINGS_DRAFT_INVALID")); }
  };
  const autosave = useEffectEvent(submit);
  useEffect(() => {
    if (discard?.pending || !ready || explicitSave || available?.state !== "available" || save.state !== "idle" || Object.keys(draft).some(name => failedNames.includes(name))) return;
    const timer = window.setTimeout(() => autosave(), 1200);
    return () => window.clearTimeout(timer);
  }, [available, discard, draft, errors, explicitSave, failedNames, ready, save.state]);
  const adopted = useEffectEvent(() => {
    if (!busy.current || attemptScope.current !== scope) adoptRetained(binding, retained, settleUnknown, (commandId, confirmed) => {
      if (!live.current || pending.current !== commandId) return;
      void input.readCurrent().then(input.acceptReadback, () => undefined);
      release(confirmed);
    });
  });
  useEffect(() => { adopted(); }, [scope, retained?.request.commandId, retained?.state]);
  return { ...drafts, save: pending.current !== undefined && attemptScope.current !== scope ? settingsScopeRecoveryState() : save, savingNames,
    locked: !input.editable || save.state === "saving" || pending.current !== undefined, explicitSave, setExplicitSave, submit };
}
