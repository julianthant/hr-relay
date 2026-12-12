import { CURRENT_FISCAL_TARGET, runCheckForTarget } from "./preflight/preflight-remedy-model.js";
import { CHECK_COPY } from "./preflight/preflight-check-copy.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Banner, DelayedSpinner, DsBodyScope, Notice, TakeoverFrame, dsSurface } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import type { SettingsSaveListener, SettingsSaveProblemListener } from "./editor/settings-attempt-model.js";
import { useEditableSettings } from "./editor/settings-editor-model.js";
import "./settings-data.css";
import "./hub-settings.css";
import { settingsSearchIndex, type SettingsSearchResult } from "./navigation/settings-search-model.js";
import { SettingsSearchTargetContext, useSettingsSearchArrival } from "./navigation/settings-search-target-model.js";
import type { AccountPage } from "./account/account-settings.js";
import { SETTINGS_DATA_SECTION_IDS, buildSettingsNav, resolveSettingsSection } from "./settings-model.js";
import { DiscardDialog, SettingsBody, SettingsNav, SettingsNavHeader } from "./settings-panels.js";
import { type StorageHealthSummary } from "./storage/storage-settings-model.js";

export type { StorageHealthSummary };

export type SettingsPageProps = {
  section: string;
  searchTarget?: string;
  dataContent?: ReactNode;
  appearance?: ReactNode;
  deleteAccount?: ReactNode;
  accountPage?: AccountPage;
  onOpenRun?: (runId: string, partitionDay: string) => void;
  actorId: string;
  profileName: string;
  descriptorFingerprint: string;
  onSection: (next: string, target?: string) => void;
  onClose: () => void;
  backToRun?: boolean;
  onSaved?: SettingsSaveListener;
  onSaveProblem?: SettingsSaveProblemListener;
  onExitGuardChange?: (guard: ((proceed: () => void) => void) | undefined) => void;
};
type Editor = ReturnType<typeof useEditableSettings>;

export function SettingsRefreshMark() {
  return <span data-settings-stale className="ml-auto mr-2 inline-flex size-4 items-center justify-center"><DelayedSpinner /></span>;
}

function useExitGuard(editor: Editor, onClose: () => void, onExitGuardChange: SettingsPageProps["onExitGuardChange"]) {
  const [pendingExit, setPendingExit] = useState<(() => void) | undefined>(undefined);
  const exitFocusTarget = useRef<HTMLElement | null>(null);
  const totalDirty = editor.dirtyCount + editor.protectedEditor.dirtyCount;
  const hasDirtyDraft = totalDirty > 0;
  useEffect(() => {
    if (!hasDirtyDraft) return undefined;
    const preventUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, [hasDirtyDraft]);
  const requestExit = useCallback((proceed: () => void): void => {
    if (hasDirtyDraft) {
      exitFocusTarget.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPendingExit(() => proceed);
      return;
    }
    proceed();
  }, [hasDirtyDraft]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || pendingExit !== undefined) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]')) return;
      event.preventDefault();
      requestExit(onClose);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, pendingExit, requestExit]);
  useEffect(() => {
    onExitGuardChange?.(requestExit);
    return () => onExitGuardChange?.(undefined);
  }, [onExitGuardChange, requestExit]);
  const discardAndExit = (): void => {
    if (pendingExit === undefined) throw new Error("Settings discard was confirmed without a pending exit");
    exitFocusTarget.current = null;
    editor.discard();
    editor.protectedEditor.discard();
    setPendingExit(undefined);
    pendingExit();
  };
  return { pendingExit, setPendingExit, exitFocusTarget, totalDirty, requestExit, discardAndExit };
}

type Arrival = Readonly<{ activeId: string | undefined; searchTarget: string | undefined; requestedTarget: string | undefined; backToRun: boolean; selected: SettingsSearchResult | undefined; hold: boolean }>;

function useSectionArrival(content: RefObject<HTMLDivElement | null>, { activeId, searchTarget, requestedTarget, backToRun, selected, hold }: Arrival) {
  const [searchVisit, setSearchVisit] = useState(0);
  const scrollPositions = useRef(new Map<string, number>());
  const target = selected?.target;
  const searchContext = useMemo(() => ({ target, visit: searchVisit }), [target, searchVisit]);
  useEffect(() => {
    const element = content.current;
    if (!element || activeId === undefined) return;
    if (searchTarget === undefined) element.scrollTop = scrollPositions.current.get(activeId) ?? 0;
    const remember = () => scrollPositions.current.set(activeId, element.scrollTop);
    element.addEventListener("scroll", remember, { passive: true });
    return () => { element.removeEventListener("scroll", remember); };
  }, [activeId, searchTarget, searchVisit]);
  useSettingsSearchArrival(content, { target, visit: searchVisit, section: activeId, label: selected?.label, hold });
  useEffect(() => { if (backToRun && requestedTarget === undefined) content.current?.focus(); }, [backToRun, requestedTarget]);
  return { searchContext, onVisit: () => setSearchVisit(visit => visit + 1) };
}

function resolvedTarget(requestedTarget: string | undefined, document: EditableSettingsWire | undefined): string | undefined {
  return requestedTarget === CURRENT_FISCAL_TARGET && document !== undefined
    ? `annualDates.FY${String(document.currentFiscalYear)}.jobEndDate` : requestedTarget;
}

function openedCheck(backToRun: boolean, requestedTarget: string | undefined) {
  const check = backToRun ? runCheckForTarget(requestedTarget) : undefined;
  return { hold: check !== undefined, name: check === undefined ? undefined : CHECK_COPY[check]?.name };
}

function SettingsNotices({ checkName, missingTarget }: { checkName: string | undefined; missingTarget: boolean }) {
  return <>
    {checkName !== undefined && <div className="settings-fix-banner"><Banner tone="info" title={`${checkName}: change the highlighted setting`} /></div>}
    {missingTarget && <Notice tone="warning" title="Setting unavailable" description="Not on the selected page." />}
  </>;
}

export function SettingsPage(page: SettingsPageProps) {
  const { section, searchTarget: requestedTarget, onClose, backToRun = false } = page;
  const editor = useEditableSettings({ actorId: page.actorId, descriptorFingerprint: page.descriptorFingerprint, onSaved: page.onSaved, onSaveProblem: page.onSaveProblem });
  const exit = useExitGuard(editor, onClose, page.onExitGuardChange);
  const settingsDocument = editor.editor.state === "loaded" ? editor.editor.document : undefined;
  const groups = useMemo(() => buildSettingsNav(settingsDocument), [settingsDocument]);
  const requested = resolveSettingsSection(groups, section);
  const resolution = requested.state === "unknown" ? resolveSettingsSection(groups, "") : requested;
  const activeId = resolution.state === "open" ? resolution.entry.id : undefined;
  const isDataSection = activeId !== undefined && SETTINGS_DATA_SECTION_IDS.has(activeId);
  if (isDataSection && page.dataContent === undefined) throw new Error("SETTINGS_DATA_CONTENT_UNAVAILABLE");
  const index = useMemo(() => settingsSearchIndex(groups, settingsDocument), [groups, settingsDocument]);
  const searchTarget = resolvedTarget(requestedTarget, settingsDocument);
  const check = openedCheck(backToRun, requestedTarget);
  const selected = index.find(result => result.target === searchTarget && result.entry.id === activeId);
  const target = selected?.target;
  const content = useRef<HTMLDivElement>(null);
  const { searchContext, onVisit } = useSectionArrival(content, { activeId, searchTarget, requestedTarget, backToRun, selected, hold: check.hold });
  const openSection = (id: string, searchTargetId?: string): void => {
    if (id === activeId) page.onSection(id, searchTargetId); else exit.requestExit(() => page.onSection(id, searchTargetId));
  };
  const header = <SettingsNavHeader refreshMark={editor.refreshing && editor.editor.state === "loaded" && <SettingsRefreshMark />} onClose={() => exit.requestExit(onClose)} />;
  return (
    <TakeoverFrame label="Settings" direction="row" animateFrame={false} className="settings-takeover">
      <SettingsNav header={header} groups={groups} index={index} activeId={activeId} searchTarget={searchTarget} editorState={editor.editor.state} onVisit={onVisit} openSection={openSection} />
      <div id="dashboard-settings-content" data-settings-target={target} tabIndex={-1} ref={content} className={cn("settings-content outline-none flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-[var(--ds-space-section)] py-[var(--ds-space-page)]", dsSurface.bodyPage)}>
        <SettingsSearchTargetContext.Provider value={searchContext}><DsBodyScope className={cn("settings-tab-body flex flex-col gap-[var(--ds-space-page)]")}>
        <SettingsNotices checkName={check.name} missingTarget={searchTarget !== undefined && settingsDocument !== undefined && target === undefined} />
        <SettingsBody page={page} editor={editor} resolution={resolution} isDataSection={isDataSection} />
        </DsBodyScope></SettingsSearchTargetContext.Provider>
      </div>
      <DiscardDialog open={exit.pendingExit !== undefined} totalDirty={exit.totalDirty} focusTarget={exit.exitFocusTarget} onKeep={() => exit.setPendingExit(undefined)} onDiscard={exit.discardAndExit} />
    </TakeoverFrame>
  );
}
export { StorageNotice } from "./storage/storage-settings.js";
