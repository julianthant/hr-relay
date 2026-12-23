import { CURRENT_FISCAL_TARGET, runCheckForTarget } from "./preflight/preflight-remedy-model.js";
import { CHECK_COPY } from "./preflight/preflight-check-copy.js";
import { useMemo, useRef, type ReactNode } from "react";
import type { SettingsExitGuard } from "../../app/navigation/navigation-model.js";
import { PageNoticeContext, PageTagContext } from "../../ds/primitives/page-notice-model.js";
import { Banner, DelayedSpinner, DsBodyScope, Notice, ReadOnlyTag, TakeoverFrame } from "../../ds/ui.js";
import { dsSurface } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import type { SettingsSaveListener, SettingsSaveProblemListener } from "./editor/settings-attempt-model.js";
import { useEditableSettings } from "./editor/settings-editor-model.js";
import "./settings-data.css";
import "./hub-settings.css";
import { settingsSearchIndex } from "./navigation/settings-search-model.js";
import { SettingsSearchTargetContext } from "./navigation/settings-search-target-model.js";
import { useExitGuard, useSectionArrival, useSettingsAccess } from "./settings-page-model.js";
import type { AccountPage } from "./account/account-settings.js";
import { SETTINGS_DATA_SECTION_IDS, buildSettingsNav, resolveSettingsSection } from "./settings-model.js";
import { DiscardDialog, SettingsBody, SettingsNav, SettingsNavHeader } from "./settings-panels.js";
import { type StorageHealthSummary } from "./storage/storage-settings-model.js";

export type { StorageHealthSummary };

export type SettingsNavigation = Readonly<{
  section: string;
  searchTarget?: string;
  backToRun?: boolean;
  onSection: (next: string, target?: string) => void;
  onClose: () => void;
  onExitGuardChange?: (guard: SettingsExitGuard | undefined) => void;
}>;

type SettingsProfile = Readonly<{
  actorId: string;
  profileName: string;
  descriptorFingerprint: string;
  accountPage?: AccountPage;
  deleteAccount?: ReactNode;
}>;

type SettingsSaveControls = Readonly<{
  onSaved?: SettingsSaveListener;
  onSaveProblem?: SettingsSaveProblemListener;
}>;

export type SettingsPageProps = Readonly<{
  navigation: SettingsNavigation;
  profile: SettingsProfile;
  save?: SettingsSaveControls;
  dataContent?: ReactNode;
  appearance?: ReactNode;
  onOpenRun?: (runId: string, partitionDay: string) => void;
}>;

export function SettingsRefreshMark() {
  return <span data-settings-stale className="ml-auto mr-2 inline-flex size-4 items-center justify-center"><DelayedSpinner /></span>;
}

function resolvedTarget(requestedTarget: string | undefined, document: EditableSettingsWire | undefined): string | undefined {
  return requestedTarget === CURRENT_FISCAL_TARGET && document !== undefined
    ? `annualDates.FY${String(document.currentFiscalYear)}.jobEndDate` : requestedTarget;
}

function openedCheck(backToRun: boolean, requestedTarget: string | undefined) {
  const check = backToRun ? runCheckForTarget(requestedTarget) : undefined;
  return { hold: check !== undefined, name: check === undefined ? undefined : CHECK_COPY[check]?.name };
}

function accessNotice(access: ReturnType<typeof useSettingsAccess>) {
  return access.id === undefined ? undefined : <div id={access.id}><Banner tone="info" title={access.title} /></div>;
}

function SettingsNotices({ checkName, missingTarget }: { checkName: string | undefined; missingTarget: boolean }) {
  return <>
    {checkName !== undefined && <div className="settings-fix-banner"><Banner tone="info" title={`${checkName}: change the highlighted setting`}>
      This workflow needs this setting. Close Settings to review your run and check again.
    </Banner></div>}
    {missingTarget && <Notice tone="warning" title="Setting unavailable" description="Not on the selected page." />}
  </>;
}

function settingsDestination(groups: ReturnType<typeof buildSettingsNav>, section: string) {
  const requested = resolveSettingsSection(groups, section);
  const resolution = requested.state === "unknown" ? resolveSettingsSection(groups, "") : requested;
  const activeId = resolution.state === "open" ? resolution.entry.id : undefined;
  return { resolution, activeId };
}

function settingsDataSection(activeId: string | undefined, dataContent: ReactNode) {
  const isDataSection = activeId !== undefined && SETTINGS_DATA_SECTION_IDS.has(activeId);
  if (isDataSection && dataContent === undefined) throw new Error("SETTINGS_DATA_CONTENT_UNAVAILABLE");
  return isDataSection;
}

function showMissingTarget(searchTarget: string | undefined, document: EditableSettingsWire | undefined, target: string | undefined) {
  return searchTarget !== undefined && document !== undefined && target === undefined;
}

export function SettingsPage(page: SettingsPageProps) {
  const { section, searchTarget: requestedTarget, onClose, onSection, onExitGuardChange, backToRun = false } = page.navigation;
  const { actorId, descriptorFingerprint } = page.profile;
  const editor = useEditableSettings({ actorId, descriptorFingerprint, onSaved: page.save?.onSaved, onSaveProblem: page.save?.onSaveProblem });
  const exit = useExitGuard(editor, onClose, onExitGuardChange);
  const settingsDocument = editor.editor.state === "loaded" ? editor.editor.document : undefined;
  const groups = useMemo(() => buildSettingsNav(settingsDocument), [settingsDocument]);
  const { resolution, activeId } = settingsDestination(groups, section);
  const access = useSettingsAccess(activeId);
  const isDataSection = settingsDataSection(activeId, page.dataContent);
  const index = useMemo(() => settingsSearchIndex(groups, settingsDocument), [groups, settingsDocument]);
  const searchTarget = resolvedTarget(requestedTarget, settingsDocument);
  const check = openedCheck(backToRun, requestedTarget);
  const selected = index.find(result => result.target === searchTarget && result.entry.id === activeId);
  const target = selected?.target;
  const content = useRef<HTMLDivElement>(null);
  const { searchContext, onVisit } = useSectionArrival(content, {
    activeId, searchTarget, requestedTarget, backToRun, selected, hold: check.hold, duoReturnFocus: page.profile.accountPage?.returnFocus,
  });
  const openSection = (id: string, searchTargetId?: string): void => {
    if (id === activeId) onSection(id, searchTargetId);
    else exit.requestExit(() => onSection(id, searchTargetId));
  };
  const header = <SettingsNavHeader refreshMark={editor.refreshing && editor.editor.state === "loaded" && <SettingsRefreshMark />} onClose={() => exit.requestExit(onClose)} />;
  return (
    <TakeoverFrame label="Settings" direction="row" animateFrame={false} className="settings-takeover">
      <SettingsNav header={header} groups={groups} index={index} activeId={activeId} searchTarget={searchTarget} editorState={editor.editor.state} onVisit={onVisit} openSection={openSection} />
      <div id="dashboard-settings-content" data-settings-target={target} aria-describedby={access.id} tabIndex={-1} ref={content}
        className={cn("settings-content outline-none flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-[var(--ds-space-section)] py-[var(--ds-space-page)]", dsSurface.bodyPage)}>
        <SettingsSearchTargetContext.Provider value={searchContext}><DsBodyScope className={cn("settings-tab-body flex flex-col gap-[var(--ds-space-page)]")}>
        <SettingsNotices checkName={check.name} missingTarget={showMissingTarget(searchTarget, settingsDocument, target)} />
        <PageNoticeContext.Provider value={accessNotice(access)}><PageTagContext.Provider value={access.sample && <ReadOnlyTag />}>
          <SettingsBody page={page} editor={editor} resolution={resolution} isDataSection={isDataSection} requestExit={exit.requestExit} />
        </PageTagContext.Provider></PageNoticeContext.Provider>
        </DsBodyScope></SettingsSearchTargetContext.Provider>
      </div>
      <DiscardDialog open={exit.pendingExit !== undefined} totalDirty={exit.totalDirty} focusTarget={exit.exitFocusTarget}
        onKeep={exit.keepEditing} onDiscard={exit.discardAndExit} />
    </TakeoverFrame>
  );
}
export { StorageNotice } from "./storage/storage-settings.js";
