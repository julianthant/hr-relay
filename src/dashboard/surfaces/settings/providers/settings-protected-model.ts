import { sameAuthority, sameScope } from "../../../app/commands/command-attempt.js";
import type { CommandExecutionScope } from "../../../app/commands/command-executor.js";
import { DashboardAccessContext, useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { useContext, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ProtectedSettingsName } from "../../../../models/config/protected-settings.js";
import { commandSaveState, settingsScopeRecoveryState, type SettingsSaveState } from "../editor/settings-attempt-model.js";
import { adoptRetained, codedState, createProtectedSaver, executeProtected, protectedCommand, retainedProtectedAttempt, type ProtectedDraft, type ProtectedInput } from "./settings-protected-save.js";
import { protectedReceipt, sameProtectedOwner } from "../../../app/commands/protected-settings-owner.js";
import { selectedDraft, sentNames, useProtectedDrafts, useSentDraft, validDraft } from "./settings-protected-drafts.js";

function useConcealment(scope: CommandExecutionScope | undefined, retained: ReturnType<typeof retainedProtectedAttempt>, draft: ProtectedDraft, clear: (names: readonly string[]) => void) {
  const installed = useContext(DashboardAccessContext) === "installed";
  const concealed = retained !== undefined && !sameAuthority(scope, retained.scope) && !(scope && sameProtectedOwner(retained.scope, scope));
  useSentDraft(!installed || concealed, retained?.request, draft, clear);
  return concealed;
}

function ownerRead(scope: CommandExecutionScope | undefined, retained: ReturnType<typeof retainedProtectedAttempt>, input: ProtectedInput) {
  if (!scope || !retained || sameAuthority(scope, retained.scope) || !sameProtectedOwner(retained.scope, scope)) return;
  if (input.actorId !== scope.actorId || input.descriptorFingerprint !== scope.settingsOwner?.descriptorHash || !input.editable || !input.readReady) return;
  return input.document?.protectedSettings.state === "available";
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

function canVerifyReceipt(retained: NonNullable<ReturnType<typeof retainedProtectedAttempt>>, input: ProtectedInput) {
  const receipt = retained.state === "settled" && protectedReceipt(retained);
  const served = input.document?.protectedSettings;
  if (!receipt || receipt.revision === undefined || !served) return false;
  return served.state === "unknown" || served.readback.revision <= receipt.revision;
}

function useAdoption(scope: CommandExecutionScope | undefined, retained: ReturnType<typeof retainedProtectedAttempt>,
  { save, input }: { save: SettingsSaveState; input: ProtectedInput },
  adopt: (current: () => boolean, returning: AbortSignal | undefined, failed: (readFailed: boolean) => void, again: boolean) => Promise<void>) {
  const ready = ownerRead(scope, retained, input);
  const request = retained?.request;
  type Check = { scope: typeof scope; request: typeof request; ready: typeof ready; readFailed?: boolean; read?: AbortController | undefined };
  const checking = useRef<Check>({ scope, request, ready });
  if (checking.current.scope !== scope || checking.current.request !== request || checking.current.ready !== ready) checking.current = { scope, request, ready };
  const active = checking.current;
  const verify = (again: boolean) => {
    if (!request || !scope || active !== checking.current || active.read || (ready && active.readFailed === false)) return;
    const read = new AbortController();
    active.read = read;
    const failed = (readFailed: boolean) => { active.readFailed = readFailed; };
    void adopt(() => active === checking.current && !read.signal.aborted, ready ? read.signal : undefined, failed, again).finally(() => {
      if (active.read === read) active.read = undefined;
    });
  };
  const adopted = useEffectEvent(verify);
  useEffect(() => {
    adopted(false);
    return () => {
      active.read?.abort();
      active.read = undefined;
    };
  }, [active]);
  if (save.state !== "unconfirmed" || !retained) return;
  if (!ready && !sameAuthority(scope, retained.scope)) return { title: save.message, retry: undefined };
  const retry = (!ready || active.readFailed) && canVerifyReceipt(retained, input) ? () => verify(true) : undefined;
  return { title: "Could not confirm the save", retry };
}

function useProtectedAutosave({ draft, errors, failedNames }: ReturnType<typeof useProtectedDrafts>[0],
  dispatch: (name?: ProtectedSettingsName) => void, available: NonNullable<ProtectedInput["document"]>["protectedSettings"] | undefined,
  { ready, explicitSave, deferredField, save }: { ready: boolean; explicitSave: boolean; deferredField: ProtectedSettingsName | undefined; save: SettingsSaveState }) {
  const autosave = useEffectEvent(() => { if (!explicitSave) dispatch(deferredField); });
  useEffect(() => {
    if (!ready || explicitSave || available?.state !== "available" || save.state !== "idle" || !validDraft(selectedDraft(draft, deferredField), errors)
      || failedNames.some(name => deferredField === undefined ? Object.hasOwn(draft, name) : name === deferredField)) return;
    const timer = window.setTimeout(() => autosave(), 1200);
    return () => window.clearTimeout(timer);
  }, [available, deferredField, draft, errors, explicitSave, failedNames, ready, save.state]);
}

function useProtectedAttempt(binding: ReturnType<typeof useDashboardCommandBinding>) {
  const [failures, setFailures] = useState(0);
  const [explicitSave, setExplicitSave] = useState(false);
  const [savingNames, setSavingNames] = useState<readonly string[]>([]);
  const pending = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const attemptScope = useRef<CommandExecutionScope | undefined>(undefined);
  const retained = retainedProtectedAttempt(binding, pending.current);
  if (pending.current === undefined) {
    pending.current = retained?.request.commandId;
    attemptScope.current = retained?.scope;
  }
  return { retained, savingNames, setSavingNames, pending, busy, attemptScope, failures, setFailures, explicitSave, setExplicitSave };
}

export function useProtectedSettings(input: ProtectedInput, { pending: discardPending, ref: discardRef }: Readonly<{ pending?: boolean; ref?: RefObject<boolean> }> = {}) {
  const binding = useDashboardCommandBinding();
  const scope = binding?.scope;
  const [save, setSave] = useState<SettingsSaveState>({ state: "idle" });
  const { retained, savingNames, setSavingNames, pending, busy, attemptScope, failures, setFailures, explicitSave, setExplicitSave } = useProtectedAttempt(binding);
  const available = input.document?.protectedSettings;
  const [drafts, clearDraft, markFailed, deferredField, defer, mark] = useProtectedDrafts(input, busy, pending, setSave);
  const { draft, errors, failedNames } = drafts;
  const concealed = useConcealment(scope, retained, draft, clearDraft);
  const live = useProtectedVisit(scope, failedNames, clearDraft);
  const [publish, settleUnknown, release] = createProtectedSaver(binding, input, [live, pending], [setSave, clearDraft, markFailed]);
  const prepareNamedSave = (name: ProtectedSettingsName): void => {
    defer(input.readReady ? undefined : name);
    setExplicitSave(false);
    if (!input.readReady) mark(name);
  };
  const dispatch = (name?: ProtectedSettingsName): void => {
    const selected = selectedDraft(draft, name);
    if (discardRef?.current || !validDraft(selected, errors) || busy.current || pending.current !== undefined || available?.state !== "available") return;
    if (name !== undefined) prepareNamedSave(name);
    if (!input.readReady) return;
    if (binding === undefined) { setSave(commandSaveState(undefined)); return; }
    try {
      const command = protectedCommand(binding, available, selected);
      busy.current = true;
      pending.current = command.commandId;
      setSave({ state: "saving" });
      setSavingNames(Object.keys(command.payload.entries));
      attemptScope.current = binding.scope;
      void executeProtected(binding, command, input, publish).finally(() => { busy.current = false; setSavingNames([]); });
    } catch { setSave(codedState("refused", "PROTECTED_SETTINGS_DRAFT_INVALID")); }
  };
  const submit = (name?: ProtectedSettingsName): void => { if (!deferredField) dispatch(name); };
  useProtectedAutosave(drafts, dispatch, available, { ready: !discardPending && input.readReady, explicitSave, deferredField, save });
  const visibleSave = pending.current !== undefined && attemptScope.current && !sameScope(scope, attemptScope.current) ? settingsScopeRecoveryState() : save;
  const verification = useAdoption(scope, retained, { save: visibleSave, input }, async (current, returning, failed, again) => {
    if (!binding || !retained || !live() || pending.current !== retained.request.commandId || (busy.current && attemptScope.current === scope)) return;
    await adoptRetained(binding, retained, settleUnknown, {
      again, returning, current: () => current() && live() && pending.current === retained.request.commandId, read: input.readCurrent, accept: input.acceptReadback, release,
      unconfirmed: readFailed => {
        failed(readFailed);
        clearDraft(sentNames(retained.request));
        setFailures(count => count + 1);
        setSave(codedState("unconfirmed", "COMMAND_OUTCOME_UNCERTAIN"));
      },
    });
  });
  return { ...drafts, concealed, verification: verification && { ...verification, failures }, save: visibleSave, savingNames,
    locked: deferredField !== undefined || !input.editable || save.state === "saving" || pending.current !== undefined, deferredField, explicitSave, setExplicitSave, submit };
}
