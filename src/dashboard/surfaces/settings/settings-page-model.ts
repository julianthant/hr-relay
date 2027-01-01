import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PrepareSettingsExit, SettingsExitGuard } from "../../app/navigation/navigation-model.js";
import { DashboardAccessContext } from "../../state/client-context-model.js";
import { ENVIRONMENT_NOTICE_ID } from "../../state/dashboard-access-model.js";
import type { useEditableSettings } from "./editor/settings-editor-model.js";
import type { SettingsSearchResult } from "./navigation/settings-search-model.js";
import { useSettingsSearchArrival } from "./navigation/settings-search-target-model.js";
import { UNIVERSITY_CREDENTIAL_LABELS } from "./editor/ui-settings-records-labels.js";
import { DUO_SECURITY_TARGET, runCheckForTarget } from "./preflight/preflight-remedy-model.js";
import type { SettingsNavigation } from "./settings.js";

type Editor = ReturnType<typeof useEditableSettings>;

export function useAccessNoticeId(): string | undefined {
  return useContext(DashboardAccessContext) === "unavailable" ? ENVIRONMENT_NOTICE_ID : undefined;
}

function useBeforeUnload(hasDirtyDraft: boolean): void {
  useEffect(() => {
    if (!hasDirtyDraft) return undefined;
    const preventUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, [hasDirtyDraft]);
}

function useExitShortcut(onClose: () => void, confirming: boolean, requestExit: (proceed: () => void) => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || confirming) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]')) return;
      event.preventDefault();
      requestExit(onClose);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, confirming, requestExit]);
}

type PendingExit = {
  proceed: () => void;
  cancel: (() => void) | undefined;
  current: (() => boolean) | undefined;
  prepare: PrepareSettingsExit | undefined;
  checking: boolean;
};

function cancelExit(latest: RefObject<PendingExit | undefined>, setDiscardChecking: Editor["setDiscardChecking"]): void {
  const cancelled = latest.current;
  latest.current = undefined;
  if (cancelled?.checking) setDiscardChecking(false);
  cancelled?.cancel?.();
}

function confirmExit(latest: RefObject<PendingExit | undefined>, closeConfirmation: () => void, keepEditing: () => void, editor: Editor): void {
  const confirmed = latest.current;
  if (confirmed === undefined) throw new Error("Settings discard was confirmed without a pending exit");
  if (confirmed.checking) return;
  const { current, prepare, proceed } = confirmed;
  if (current?.() === false) {
    keepEditing();
    return;
  }
  if (prepare === undefined) {
    editor.discard();
    editor.protectedEditor.discard();
    closeConfirmation();
    proceed();
    return;
  }
  confirmed.checking = true;
  editor.setDiscardChecking(true);
  const stillPending = () => latest.current === confirmed;
  void prepare(stillPending).then(navigate => {
    if (!stillPending()) return;
    if (current?.() !== false && navigate?.()) closeConfirmation();
    else keepEditing();
  });
}

type ExitFocus = { element: HTMLElement; fallback: HTMLElement | null };

function focusedOrigin(): ExitFocus | null {
  const element = document.activeElement;
  return element instanceof HTMLElement ? { element, fallback: element.closest<HTMLElement>('[role="dialog"]') } : null;
}

function takeExitFocus(latest: RefObject<PendingExit | undefined>, owed: RefObject<ExitFocus | null>): ExitFocus | null {
  if (latest.current !== undefined) return null;
  const origin = owed.current;
  owed.current = null;
  return origin;
}

export function useExitGuard(editor: Editor, onClose: () => void, onExitGuardChange: SettingsNavigation["onExitGuardChange"]) {
  const [pendingExit, setPendingExit] = useState<PendingExit>();
  const latestExit = useRef<typeof pendingExit>(undefined);
  const exitFocusTarget = useRef<ExitFocus | null>(null);
  const confirmationShown = useRef(false);
  confirmationShown.current = pendingExit !== undefined;
  const { setDiscardChecking } = editor;
  const totalDirty = editor.dirtyCount + editor.protectedEditor.dirtyCount;
  const hasDirtyDraft = totalDirty > 0;
  const dirtyNow = useRef(hasDirtyDraft);
  dirtyNow.current = hasDirtyDraft;
  useBeforeUnload(hasDirtyDraft);
  const requestExit = useCallback<SettingsExitGuard>((proceed, cancel, current, prepare) => {
    const replacing = latestExit.current !== undefined || confirmationShown.current;
    cancelExit(latestExit, setDiscardChecking);
    const next = dirtyNow.current ? { proceed, cancel, current, prepare, checking: false } : undefined;
    const originOwed = exitFocusTarget.current !== null && (replacing || document.activeElement === document.body);
    if (next === undefined) exitFocusTarget.current = null;
    else if (!originOwed) exitFocusTarget.current = focusedOrigin();
    latestExit.current = next;
    setPendingExit(next);
    if (next !== undefined) return;
    if (prepare === undefined) proceed();
    else void prepare(() => true).then(navigate => { if (current?.() !== false) navigate?.(); });
  }, [setDiscardChecking]);
  useExitShortcut(onClose, pendingExit !== undefined, requestExit);
  useEffect(() => {
    onExitGuardChange?.(requestExit);
    return () => {
      cancelExit(latestExit, setDiscardChecking);
      onExitGuardChange?.(undefined);
    };
  }, [onExitGuardChange, requestExit, setDiscardChecking]);
  const keepEditing = (): void => {
    setPendingExit(undefined);
    cancelExit(latestExit, setDiscardChecking);
  };
  const closeConfirmation = (): void => {
    exitFocusTarget.current = null;
    if (latestExit.current?.checking) setDiscardChecking(false);
    latestExit.current = undefined;
    setPendingExit(undefined);
  };
  return { pendingExit, keepEditing, totalDirty, requestExit,
    takeExitFocus: () => takeExitFocus(latestExit, exitFocusTarget),
    discardAndExit: () => confirmExit(latestExit, closeConfirmation, keepEditing, editor) };
}

type Arrival = Readonly<{
  activeId: string | undefined; searchTarget: string | undefined; requestedTarget: string | undefined;
  backToRun: boolean; selected: SettingsSearchResult | undefined; hold: boolean; duoReturnFocus?: RefObject<boolean>;
}>;

export function useSectionArrival(content: RefObject<HTMLDivElement | null>, { activeId, searchTarget, requestedTarget, backToRun, selected, hold, duoReturnFocus }: Arrival) {
  const [searchVisit, setSearchVisit] = useState(0);
  const scrollPositions = useRef(new Map<string, number>());
  const leaveSheet = useRef<(() => void) | undefined>(undefined);
  const target = selected?.target;
  const searchContext = useMemo(() => ({ target, visit: searchVisit }), [target, searchVisit]);
  useEffect(() => {
    const element = content.current;
    if (!element || activeId === undefined) return;
    if (searchTarget === undefined) element.scrollTop = scrollPositions.current.get(activeId) ?? 0;
    const remember = () => scrollPositions.current.set(activeId, element.scrollTop);
    element.addEventListener("scroll", remember, { passive: true });
    return () => { element.removeEventListener("scroll", remember); };
  }, [content, activeId, searchTarget, searchVisit]);
  const ssoTarget = hold && activeId === "account" && runCheckForTarget(requestedTarget) === "secrets.ucpath-sso" ? requestedTarget : undefined;
  const label = ssoTarget === undefined ? selected?.label : UNIVERSITY_CREDENTIAL_LABELS[ssoTarget.slice("protected.".length)];
  useSettingsSearchArrival(content, {
    target: ssoTarget ?? target, visit: searchVisit, section: activeId, label, hold,
    duoReturnFocus: target === DUO_SECURITY_TARGET ? duoReturnFocus : undefined,
  });
  useEffect(() => { if (backToRun && requestedTarget === undefined) content.current?.focus(); }, [content, backToRun, requestedTarget]);
  return { searchContext, leaveSheet, onVisit: () => setSearchVisit(visit => visit + 1) };
}
