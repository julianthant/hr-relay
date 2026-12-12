import type { CommandExecutionScope } from "../../../app/commands/command-executor.js";
import { useDashboardCommandBinding } from "../../../state/client-context.js";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import { commandSaveState, settingsScopeRecoveryState, type ProtectedSettingsAttempt, type SettingsSaveState } from "../editor/settings-attempt-model.js";
import { adoptRetainedAttempt, draftInvalidState, protectedCommand, protectedSaveOptions, protectedValue, retainedProtectedAttempt, type ProtectedDraft, type ProtectedInput, type ProtectedSaveContext } from "./settings-protected-save.js";

type Errors = Partial<Record<ProtectedSettingsName, string>>;
type DraftGuards = Readonly<{ input: ProtectedInput; busy: RefObject<boolean>; pending: RefObject<string | undefined>; setSave: (save: SettingsSaveState) => void }>;
type Drafts = ReturnType<typeof useProtectedDrafts>;

const hasErrors = (errors: Errors) => Object.values(errors).some(error => error !== undefined);

function useProtectedDrafts({ input, busy, pending, setSave }: DraftGuards) {
  const [draft, setDraft] = useState<ProtectedDraft>({});
  const [errors, setErrors] = useState<Errors>({});
  const [failedNames, setFailedNames] = useState<readonly string[]>([]);
  const available = input.document?.protectedSettings;
  const blocked = () => busy.current || pending.current !== undefined;
  const writable = () => input.editable && !blocked() && available?.state === "available";
  const forgive = (name: string): void => setFailedNames(previous => previous.filter(candidate => candidate !== name));
  const update = (name: ProtectedSettingsName, raw: string): void => {
    if (!writable() || available?.state !== "available" || !available.rows.some(row => row.name === name)) return;
    let error: string | undefined;
    try { protectedValue(name, raw); } catch { error = "Enter a valid value for this credential."; }
    forgive(name); setDraft(previous => ({ ...previous, [name]: { kind: "set", raw } }));
    setErrors(previous => ({ ...previous, [name]: error })); setSave({ state: "idle" });
  };
  const clear = (name: ProtectedSettingsName): void => {
    if (!writable()) return;
    forgive(name); setDraft(previous => ({ ...previous, [name]: { kind: "clear" } }));
    setErrors(previous => ({ ...previous, [name]: undefined })); setSave({ state: "idle" });
  };
  const reset = (name: ProtectedSettingsName): void => {
    if (blocked()) return;
    setDraft(previous => { const next = { ...previous }; delete next[name]; return next; });
    setErrors(previous => ({ ...previous, [name]: undefined })); forgive(name);
    if (Object.keys(draft).every(key => key === name)) setSave({ state: "idle" });
  };
  const discard = (): void => {
    if (busy.current) return;
    pending.current = undefined; setDraft({}); setErrors({}); setFailedNames([]); setSave({ state: "idle" });
  };
  const clearDraft = (): void => { setDraft({}); setErrors({}); };
  return { draft, errors, failedNames, setFailedNames, clearDraft, update, clear, reset, discard };
}

function useProtectedAutosave(input: ProtectedInput, drafts: Drafts, held: boolean, submit: () => void): void {
  const { draft, errors, failedNames } = drafts;
  const available = input.document?.protectedSettings;
  const autosave = useEffectEvent(submit);
  useEffect(() => {
    if (held || !input.readReady || available?.state !== "available" || Object.keys(draft).some(name => failedNames.includes(name))
      || Object.keys(draft).length === 0 || hasErrors(errors)) return;
    const timer = window.setTimeout(() => autosave(), 1200);
    return () => window.clearTimeout(timer);
  }, [available, draft, errors, held, failedNames, input.readReady]);
}

function holdRetained(retained: ReturnType<typeof retainedProtectedAttempt>, pending: RefObject<string | undefined>, attemptScope: RefObject<CommandExecutionScope | undefined>): void {
  if (retained === undefined) return;
  if (pending.current === undefined && retained.request.family === "settings" && retained.request.type === "apply-protected-settings") pending.current = retained.request.commandId;
  if (attemptScope.current === undefined) attemptScope.current = retained.scope;
}

export function useProtectedSettings(input: ProtectedInput) {
  const binding = useDashboardCommandBinding();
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
  holdRetained(retained, pending, attemptScope);
  const available = input.document?.protectedSettings;
  const drafts = useProtectedDrafts({ input, busy, pending, setSave });
  const context: ProtectedSaveContext = { binding, input, live, pending, readingBack, setSave, clearDraft: drafts.clearDraft, setFailedNames: drafts.setFailedNames };
  const perform = async (command: ProtectedSettingsAttempt): Promise<void> => {
    if (busy.current || binding === undefined) return;
    busy.current = true; pending.current = command.commandId; setSave({ state: "saving" }); setSavingNames(Object.keys(command.payload.entries));
    attemptScope.current = binding.scope;
    try {
      await binding.executor.execute(command, protectedSaveOptions(command, { ...context, binding }));
    } finally { busy.current = false; setSavingNames([]); }
  };
  const submit = (): void => {
    if (!input.readReady || busy.current || pending.current !== undefined || available?.state !== "available" || Object.keys(drafts.draft).length === 0 || hasErrors(drafts.errors)) return;
    if (binding === undefined) { setSave(commandSaveState(undefined)); return; }
    try { void perform(protectedCommand(binding, available, drafts.draft)); } catch { setSave(draftInvalidState()); }
  };
  useProtectedAutosave(input, drafts, explicitSave || save.state !== "idle", submit);
  const adopted = useEffectEvent(() => adoptRetainedAttempt(retained, context, busy.current && attemptScope.current === binding?.scope));
  useEffect(() => { adopted(); }, [binding?.scope, retained?.request.commandId, retained?.state]);
  const shown = pending.current !== undefined && attemptScope.current !== binding?.scope ? settingsScopeRecoveryState() : save;
  return { draft: drafts.draft, errors: drafts.errors, save: shown, dirtyCount: Object.keys(drafts.draft).length, savingNames, failedNames: drafts.failedNames, locked: !input.editable || save.state === "saving" || pending.current !== undefined,
    explicitSave, setExplicitSave, update: drafts.update, clear: drafts.clear, reset: drafts.reset, discard: drafts.discard, submit };
}
