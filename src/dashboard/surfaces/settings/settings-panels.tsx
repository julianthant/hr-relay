import { ArrowLeft, ArrowUp, ChartNoAxesColumn, Check, CircleAlert, ClipboardList, Folder, Gauge, Keyboard, ListTree, Monitor, SlidersHorizontal, Table2, User } from "lucide-react";
import { useMemo, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { EditableSettingsSectionIdSchema } from "../../../models/dashboard/settings-editor.js";
import type { SettingsExitGuard } from "../../app/navigation/navigation-model.js";
import { useViewState } from "../../app/navigation/view-route-model.js";
import { Button, DelayedSpinner, Dialog, DialogContent, DialogFooter, FailureNotice, NavRow, Banner, PageHeading, SearchInput, SectionLabel } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { plural } from "../shared/status/format.js";
import { SheetsV2 } from "../spreadsheets/design/sheets-v2.js";
import { AccountSettings } from "./account/account-settings.js";
import { SettingsAuthoritySection } from "./editor/settings-authorities.js";
import type { useEditableSettings } from "./editor/settings-editor-model.js";
import type { SettingsSaveProblemRow } from "./editor/settings-save-problem-model.js";
import { EditableSettingsSection } from "./editor/settings-editor.js";
import type { useExitGuard } from "./settings-page-model.js";
import { DeleteAccountControl } from "./general/ui-settings-records-general-paths.js";
import { KeyboardSection } from "./navigation/settings-keyboard.js";
import { searchSettings, type SettingsSearchResult } from "./navigation/settings-search-model.js";
import { CREDENTIALS_UNAVAILABLE, SETTINGS_KEYBOARD_SECTION_ID, type SettingsNavEntry, type SettingsNavGroup, type SettingsNavIcon, type SettingsSectionResolution } from "./settings-model.js";
import type { SettingsPageProps } from "./settings.js";

type Editor = ReturnType<typeof useEditableSettings>;
type OpenSection = (id: string, searchTargetId?: string) => void;

const RENDERED_SERVED_SECTION_IDS: ReadonlySet<string> = new Set([
  ...EditableSettingsSectionIdSchema.options,
  "credentials",
]);

const NAV_ICON: Record<SettingsNavIcon, typeof Folder> = {
  general: SlidersHorizontal,
  credentials: User,
  display: Monitor,
  performance: Gauge,
  paths: Folder,
  storage: Folder,
  preflight: Check,
  routes: ArrowUp,
  capabilities: Table2,
  keyboard: Keyboard,
  unrendered: CircleAlert,
  spreadsheets: Table2,
  records: ClipboardList,
  explorer: ListTree,
  activity: ChartNoAxesColumn,
};

const modifiedClick = (event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) =>
  event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

function SectionButton({ entry, active, onClick }: { entry: SettingsNavEntry; active: boolean; onClick: () => void }) {
  const Icon = NAV_ICON[entry.icon];
  return (
    <NavRow
      href={`?settings=${encodeURIComponent(entry.id)}`}
      selected={active}
      icon={<Icon className={dsIcon.md} />}
      label={entry.label}
      onClick={(event) => {
        if (modifiedClick(event)) return;
        event.preventDefault();
        onClick();
      }}
    />
  );
}

function SearchResultLink({ result, active, onSelect }: { result: SettingsSearchResult; active: boolean; onSelect: () => void }) {
  const Icon = NAV_ICON[result.entry.icon];
  const params = new URLSearchParams({ settings: result.entry.id });
  if (result.target !== undefined) params.set("settingsTarget", result.target);
  return <a tabIndex={0} href={`?${params.toString()}`} aria-current={active ? "location" : undefined}
    className={cn("settings-search-result", dsFocus, active && "settings-search-result-active")}
    onClick={event => {
      if (modifiedClick(event)) return;
      event.preventDefault();
      onSelect();
    }}>
    <Icon aria-hidden className={dsIcon.md} /><span><span>{result.label}</span><small>{result.context}</small></span>
  </a>;
}

function moveResultFocus(event: KeyboardEvent<HTMLDivElement>, results: HTMLDivElement | null, search: HTMLInputElement | null): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const links = [...(results?.querySelectorAll<HTMLElement>("a") ?? [])];
  const current = links.indexOf(document.activeElement as HTMLElement);
  if (current < 0) return;
  event.preventDefault();
  if (event.key === "ArrowUp" && current === 0) search?.focus();
  else links[Math.min(links.length - 1, current + (event.key === "ArrowDown" ? 1 : -1))]?.focus();
}

function emptySearchText(editorState: Editor["editor"]["state"]): string {
  if (editorState === "loading") return "Reading settings…";
  return editorState === "failed" ? "Settings fields unavailable" : "No settings found";
}

export function SettingsNav({ header, groups, index, activeId, searchTarget, editorState, onVisit, openSection }: {
  header: ReactNode; groups: readonly SettingsNavGroup[]; index: readonly SettingsSearchResult[]; activeId: string | undefined; searchTarget: string | undefined;
  editorState: Editor["editor"]["state"]; onVisit: () => void; openSection: OpenSection;
}) {
  const [navQuery, setNavQuery] = useViewState("settingsQuery", "", "replace");
  const navSearch = useRef<HTMLInputElement>(null);
  const searchResults = useRef<HTMLDivElement>(null);
  const results = useMemo(() => searchSettings(index, navQuery), [index, navQuery]);
  const select = (result: SettingsSearchResult) => {
    onVisit();
    openSection(result.entry.id, result.target);
  };
  return <nav aria-label="Settings sections" className="settings-panel-nav rail-scroll">
    {header}
    <SearchInput ref={navSearch} aria-label="Search settings" placeholder="Search" value={navQuery} onChange={event => setNavQuery(event.target.value)} onClear={() => setNavQuery("")} className="settings-nav-search"
      aria-controls={navQuery.trim() ? "settings-search-results" : undefined}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "ArrowDown" && results.length > 0) {
          event.preventDefault();
          searchResults.current?.querySelector<HTMLElement>("a")?.focus();
        }
        if (event.key === "Enter" && results[0]) {
          event.preventDefault();
          select(results[0]);
        }
      }} />
    {navQuery.trim() ? <div id="settings-search-results" ref={searchResults} className="settings-search-results" onKeyDown={event => moveResultFocus(event, searchResults.current, navSearch.current)}>
      {results.length > 0 && <span className="sr-only" role="status">{plural(results.length, "setting")} found</span>}
      {results.map(result => <SearchResultLink key={result.id} result={result} active={result.entry.id === activeId && result.target === searchTarget} onSelect={() => select(result)} />)}
      {results.length === 0 && <p role="status" className="text-caption text-ui-muted px-2">{emptySearchText(editorState)}</p>}
    </div> : groups.map(group => <div key={group.id} className="settings-nav-group"><span>{group.heading}</span>
      {group.entries.map(entry => <SectionButton key={entry.id} entry={entry} active={entry.id === activeId} onClick={() => openSection(entry.id)} />)}</div>)}
  </nav>;
}

export function SettingsNavHeader({ refreshMark, onClose }: { refreshMark: ReactNode; onClose: () => void }) {
  return <header className="settings-nav-header">
    <h2 className="sr-only">Settings</h2>
    <NavRow className="settings-nav-back" icon={<ArrowLeft />} label="Back to app" aria-label="Back to app, Close settings" onClick={onClose} />
    {refreshMark}
  </header>;
}

function credentialsReady(editor: Editor): boolean | "unknown" {
  const { protectedEditor: credentials } = editor;
  if (editor.editor.state !== "loaded" || editor.locked || editor.refreshing || credentials.locked || credentials.dirtyCount > 0) return "unknown";
  const store = editor.editor.document.protectedSettings;
  if (store.state !== "available" || credentials.save.state !== "idle" && credentials.save.state !== "applied") return "unknown";
  return store.readback.entries.ucpathUserId.present && store.readback.entries.ucpathPassword.present;
}

function AccountSection({ page, editor, saveProblem, requestExit }: {
  page: SettingsPageProps; editor: Editor; saveProblem: SettingsSaveProblemRow; requestExit: SettingsExitGuard;
}) {
  const { accountPage, profileName, deleteAccount } = page.profile;
  if (accountPage === undefined) return <SettingsAuthoritySection editor={editor} sectionId="credentials" profileName={profileName} />;
  const store = editor.editor.state === "loaded" ? editor.editor.document.protectedSettings : undefined;
  const begin = accountPage.onDuoSetup;
  const openSetup = async (present = () => true) => {
    if (!accountPage.duoNotSetUp) return begin?.(present, requestExit);
    try {
      const fresh = (await editor.readCurrent()).protectedSettings;
      if (fresh.state !== "available") return "Could not verify UCSD sign-in. Reopen Account to try again.";
      if (store?.state !== "available" || fresh.readback.revision !== store.readback.revision
        || !fresh.readback.entries.ucpathUserId.present || !fresh.readback.entries.ucpathPassword.present) {
        return "UCSD sign-in changed. Check both fields before starting Duo setup.";
      }
    } catch { return "Could not verify UCSD sign-in. Reopen Account to try again."; }
    return present() ? begin?.(present, requestExit) : undefined;
  };
  const account = begin ? { ...accountPage, onDuoSetup: (present = () => true) => new Promise<string | undefined>(resolve => {
    requestExit(() => resolve(present() ? openSetup(present) : undefined), () => resolve(undefined));
  }) } : accountPage;
  return <AccountSettings page={account} saveProblem={saveProblem} credentialsReady={credentialsReady(editor)}
    ucpath={<SettingsAuthoritySection editor={editor} sectionId="credentials" profileName={profileName} embedded />}
    credentialsNotice={editor.editor.state === "failed" ? <FailureNotice form="row" sentence={CREDENTIALS_UNAVAILABLE} action={{ label: "Retry", onClick: editor.reload }} /> : undefined}
    deleteAccount={<DeleteAccountControl key={deleteAccount?.owner} presentation={deleteAccount?.presentation ?? { state: "unavailable" }} />} />;
}

function UnrenderedSection({ entry }: { entry: SettingsNavEntry }) {
  return <section aria-label={entry.label} className="flex flex-col gap-[var(--ds-space-tight)]">
    <SectionLabel>{entry.label}</SectionLabel>
    <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>
      This build has no renderer for the served section “{entry.id}”.
    </span>
  </section>;
}

type LeaveSheet = RefObject<(() => void) | undefined>;

function OpenSectionBody({ page, editor, entry, saveProblem, requestExit, leaveSheet }: {
  page: SettingsPageProps; editor: Editor; entry: SettingsNavEntry; saveProblem: SettingsSaveProblemRow; requestExit: SettingsExitGuard; leaveSheet: LeaveSheet;
}) {
  const editable = EditableSettingsSectionIdSchema.safeParse(entry.id).success;
  return <>
    {entry.id === "spreadsheets" && <SheetsV2 onOpenRun={page.onOpenRun} leaveSheet={leaveSheet} />}
    {entry.id === SETTINGS_KEYBOARD_SECTION_ID && (editor.editor.state === "loaded"
      ? <KeyboardSection onSaved={page.save?.onSaved} /> : <DelayedSpinner label="Loading shortcuts" />)}
    {editable && <EditableSettingsSection editor={editor} sectionId={entry.id} appearance={page.appearance} />}
    {entry.id === "account" && <AccountSection page={page} editor={editor} saveProblem={saveProblem} requestExit={requestExit} />}
    {entry.source === "served" && !RENDERED_SERVED_SECTION_IDS.has(entry.id) && <UnrenderedSection entry={entry} />}
  </>;
}

export function SettingsBody({ page, editor, resolution, isDataSection, saveProblem, requestExit, leaveSheet }: {
  page: SettingsPageProps; editor: Editor; resolution: SettingsSectionResolution; isDataSection: boolean; saveProblem: SettingsSaveProblemRow; requestExit: SettingsExitGuard; leaveSheet: LeaveSheet;
}) {
  const active = resolution.state === "open" ? resolution.entry : undefined;
  const failed = editor.editor.state === "failed" && !isDataSection && active?.id !== "spreadsheets" && active?.id !== "account";
  return <>
    {failed && active !== undefined && EditableSettingsSectionIdSchema.safeParse(active.id).success && <PageHeading title={active.label} />}
    {failed && (
      <FailureNotice empty className="min-h-[60vh]" sentence="Could not load settings" action={{ label: "Retry", onClick: editor.reload }} />
    )}
    {resolution.state === "empty" && <Banner tone="warning" title="No settings sections" />}
    {isDataSection && page.dataContent}
    {!failed && resolution.state === "open" && <OpenSectionBody page={page} editor={editor} entry={resolution.entry} saveProblem={saveProblem} requestExit={requestExit} leaveSheet={leaveSheet} />}
  </>;
}

type DiscardDialogProps = { open: boolean; totalDirty: number; focusTarget: ReturnType<typeof useExitGuard>["exitFocusTarget"]; onKeep: () => void; onDiscard: () => void };

export function DiscardDialog({ open, totalDirty, focusTarget, onKeep, onDiscard }: DiscardDialogProps) {
  return <Dialog open={open} onOpenChange={(next) => { if (!next) onKeep(); }}>
    <DialogContent
      size="sm"
      className="ds-body-overlay"
      onCloseAutoFocus={(event) => {
        const origin = focusTarget.current;
        focusTarget.current = null;
        const target = origin?.element.isConnected && !origin.element.matches(":disabled,[hidden], [hidden] *") ? origin.element : origin?.fallback;
        if (!target?.isConnected) return;
        event.preventDefault();
        target.focus();
      }}
      title="Discard changes?"
      description={`${plural(totalDirty, "unsaved change")} will be lost.`}
    >
      <DialogFooter>
        <Button variant="secondary" onClick={onKeep}>Keep editing</Button>
        <Button variant="danger" onClick={onDiscard}>Discard changes</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
