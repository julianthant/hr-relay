import { CURRENT_FISCAL_TARGET, runCheckForTarget } from "./preflight/preflight-remedy-model.js";
import { CHECK_COPY } from "./preflight/preflight-check-copy.js";
import { useMemo, useRef, type ReactNode } from "react";
import type { SettingsExitGuard } from "../../app/navigation/navigation-model.js";
import { Banner, DelayedSpinner, DsBodyScope, FailureNotice, Notice, TakeoverFrame } from "../../ds/ui.js";
import { dsSurface } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { EditableSettingsSectionIdSchema, type EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import type { SettingsSaveListener, SettingsSaveProblemListener } from "./editor/settings-attempt-model.js";
import { useEditableSettings } from "./editor/settings-editor-model.js";
import { useSettingsSaveProblem } from "./editor/settings-save-problem-model.js";
import "./settings-data.css";
import "./hub-settings.css";
import { settingsSearchIndex } from "./navigation/settings-search-model.js";
import { SettingsSearchTargetContext } from "./navigation/settings-search-target-model.js";
import { useExitGuard, useSectionArrival, useAccessNoticeId } from "./settings-page-model.js";
import type { AccountPage } from "./account/account-settings.js";
import type { AccountDeletionControl } from "./general/delete-account-model.js";
import { CREDENTIALS_UNKNOWN, SETTINGS_DATA_SECTION_IDS, buildSettingsNav, resolveSettingsSection } from "./settings-model.js";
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
  deleteAccount?: AccountDeletionControl | undefined;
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

type SaveFailure = Readonly<{ attempt: number | string; title?: string | undefined; retry?: () => void }>;

function SettingsNotices({ checkName, missingTarget, stale, saveFailures }: {
  checkName: string | undefined; missingTarget: boolean; stale: boolean; saveFailures: readonly SaveFailure[];
}) {
  const failures = saveFailures.flatMap(({ attempt, title, retry }) => title === undefined ? []
    : [<FailureNotice className="settings-save-problem" key={attempt} form="row" sentence={title} {...(retry && { action: { label: "Retry", onClick: retry } })} />]);
  return <>
    {stale || checkName !== undefined ? <div className="settings-notices">
      {stale && <Banner form="row" tone="warning" title="Settings may be out of date; reopen Settings" />}
      {failures.length > 0 ? failures : (checkName !== undefined && <Banner tone="info" title={`${checkName}: change the highlighted setting`} />)}
    </div> : failures}
    {missingTarget && <Notice tone="warning" title="Setting unavailable" />}
  </>;
}

function showStaleSettings(editor: ReturnType<typeof useEditableSettings>, activeId: string | undefined) {
  return editor.editor.state === "loaded" && editor.readProblem !== undefined
    && (activeId === "account" || EditableSettingsSectionIdSchema.safeParse(activeId).success);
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

function credentialHold(editor: ReturnType<typeof useEditableSettings>): SaveFailure | undefined {
  const { verification } = editor.protectedEditor;
  if (verification) return { attempt: `credentials-${verification.failures}`, title: verification.title, ...(verification.retry && { retry: verification.retry }) };
  return editor.credentialsUncertain ? { attempt: "credentials", title: "Could not confirm the save", retry: editor.reload } : undefined;
}

function settingsProblem(editor: ReturnType<typeof useEditableSettings>, problem: ReturnType<typeof useSettingsSaveProblem>, account: boolean): SaveFailure {
  const { attempt } = problem;
  if (editor.save.state === "conflict") return { attempt, title: editor.save.message };
  if (editor.uncertain) return { attempt, title: "Could not confirm the save" };
  if (account && !problem.title && editor.editor.state === "loaded" && editor.editor.document.protectedSettings.state === "unknown") {
    return { attempt, title: CREDENTIALS_UNKNOWN };
  }
  return problem;
}

function settingsFailures(editor: ReturnType<typeof useEditableSettings>, problem: ReturnType<typeof useSettingsSaveProblem>, account: boolean): readonly SaveFailure[] {
  const hold = credentialHold(editor);
  if (!hold) return [settingsProblem(editor, problem, account)];
  const other = settingsProblem(editor, problem, false);
  if (hold.title !== other.title) return [hold, other];
  return [{ ...hold, title: "Could not confirm the credential save" }, { ...other, title: "Could not confirm the settings save" }];
}

export function SettingsPage(page: SettingsPageProps) {
  const { section, searchTarget: requestedTarget, onClose, onSection, onExitGuardChange, backToRun = false } = page.navigation;
  const { actorId, descriptorFingerprint } = page.profile;
  const content = useRef<HTMLDivElement>(null);
  const problem = useSettingsSaveProblem(content, section, page.save?.onSaveProblem);
  const onSaved: SettingsSaveListener = notice => {
    problem.clear();
    page.save?.onSaved?.(notice);
  };
  const editor = useEditableSettings({ actorId, descriptorFingerprint, onSaved, onSaveProblem: problem.report });
  const exit = useExitGuard(editor, onClose, onExitGuardChange);
  const settingsDocument = editor.editor.state === "loaded" ? editor.editor.document : undefined;
  const groups = useMemo(() => buildSettingsNav(settingsDocument), [settingsDocument]);
  const { resolution, activeId } = settingsDestination(groups, section);
  const saveFailures = settingsFailures(editor, problem, activeId === "account" && page.profile.accountPage !== undefined);
  const accessNoticeId = useAccessNoticeId();
  const isDataSection = settingsDataSection(activeId, page.dataContent);
  const index = useMemo(() => settingsSearchIndex(groups, settingsDocument), [groups, settingsDocument]);
  const searchTarget = resolvedTarget(requestedTarget, settingsDocument);
  const check = openedCheck(backToRun, requestedTarget);
  const selected = index.find(result => result.target === searchTarget && result.entry.id === activeId);
  const target = selected?.target;
  const { searchContext, onVisit, leaveSheet } = useSectionArrival(content, {
    activeId, searchTarget, requestedTarget, backToRun, selected, hold: check.hold, duoReturnFocus: page.profile.accountPage?.returnFocus,
  });
  const openSection = (id: string, searchTargetId?: string): void => {
    if (id === activeId) {
      if (id === "spreadsheets") leaveSheet.current?.();
      onSection(id, searchTargetId);
    }
    else exit.requestExit(() => onSection(id, searchTargetId));
  };
  const header = <SettingsNavHeader refreshMark={editor.refreshing && editor.editor.state === "loaded" && <SettingsRefreshMark />} onClose={() => exit.requestExit(onClose)} />;
  return (
    <TakeoverFrame label="Settings" direction="row" animateFrame={false} className="settings-takeover">
      <SettingsNav header={header} groups={groups} index={index} activeId={activeId} searchTarget={searchTarget} editorState={editor.editor.state} onVisit={onVisit} openSection={openSection} />
      <div id="dashboard-settings-content" data-settings-target={target} aria-describedby={accessNoticeId} tabIndex={-1} ref={content}
        className={cn("settings-content outline-none flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-[var(--ds-space-section)] py-[var(--ds-space-page)]", dsSurface.bodyPage)}>
        <SettingsSearchTargetContext.Provider value={searchContext}><DsBodyScope className={cn("settings-tab-body flex flex-col gap-[var(--ds-space-page)]")}>
        <SettingsNotices saveFailures={saveFailures} stale={!editor.credentialsUncertain && showStaleSettings(editor, activeId)}
          checkName={check.name} missingTarget={showMissingTarget(searchTarget, settingsDocument, target)} />
        <SettingsBody page={page} editor={editor} resolution={resolution} isDataSection={isDataSection} saveProblem={problem} requestExit={exit.requestExit} leaveSheet={leaveSheet} />
        </DsBodyScope></SettingsSearchTargetContext.Provider>
      </div>
      <DiscardDialog open={exit.pendingExit !== undefined} totalDirty={exit.totalDirty} focusTarget={exit.exitFocusTarget}
        onKeep={exit.keepEditing} onDiscard={exit.discardAndExit} />
    </TakeoverFrame>
  );
}
export { StorageNotice } from "./storage/storage-settings.js";
