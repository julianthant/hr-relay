import { inboxMessage, type InboxWiring } from "../../state/inbox-wiring-adapter.js";
import { memo, useState, type ReactNode } from "react";
import { AppLockup } from "./app-lockup.js";
import { LogOut, PanelLeft, Settings } from "lucide-react";
import { IconButton, Tooltip, useToasts } from "../../ds/ui.js";
import type { NavbarData, NavbarSearchResult } from "./search/navbar-view-model.js";
import type { PaletteAction } from "./search/search-palette-model.js";
import { shortcutLabel, useShortcutPreferences } from "../settings/navigation/keyboard-preferences-model.js";
import { RailSearch } from "./search/navbar-view.js";
import { NotificationsPopover, type NotificationsShow } from "../notifications/notifications-popover.js";
import { useNotificationAlert, useNotificationRailModel } from "../notifications/notification-rail-model.js";
import type { NotificationDestination } from "../notifications/notifications-view-model.js";
import type { WorkflowCountWire } from "./shell-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { WorkflowRail } from "./workflow-rail.js";
import { useRailCollapsed } from "./workflow-rail-model.js";
import { SETTINGS_GEAR_ID } from "../settings/settings-model.js";

export type WorkspaceRailWorkflows = Readonly<{
  workflows: readonly WorkflowCatalogEntry[]; counts?: readonly WorkflowCountWire[] | undefined; active: string;
  onSelect: (id: string) => void; onStartRun: (id: string) => void; canStartRun: (id: string) => boolean;
}>;
export type WorkspaceRailProfile = Readonly<{
  account?: { name: string; initials: string; email?: string | undefined } | undefined; onSettings: () => void; onLogout: () => void; sessionControls: ReactNode;
}>;

export const WorkspaceRail = memo(function WorkspaceRail({ rail, profile, settingsOpen, inbox, onOpenNotification, searchData, onSearch, onSearchAction }: {
  rail: WorkspaceRailWorkflows; profile: WorkspaceRailProfile;
  settingsOpen: boolean;
  inbox: InboxWiring;
  searchData: NavbarData;
  onSearchAction: (action: PaletteAction) => void;
  onSearch: (result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => void;
  onOpenNotification: (destination: NotificationDestination, opened: () => void, refused: (message: string) => void) => void;
}) {
  const { workflows, counts, active, onSelect, onStartRun, canStartRun } = rail;
  const { account, onSettings, onLogout, sessionControls } = profile;
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState<NotificationsShow>("all");
  const { toast } = useToasts();
  const onAlert = useNotificationAlert();
  const notificationRail = useNotificationRailModel({ open, onAlert, setOpen, onOpenNotification, served: inbox,
    onRefused: (item, message) => toast({ tone: "danger", key: "notification-refused", title: item.kind === "run" ? "Couldn't open this run" : "Couldn't open this notification",
      ...(message === inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE") ? {} : { description: message }) }) });
  const start = useShortcutPreferences().bindings.start[0];
  const [collapsed, setCollapsed] = useRailCollapsed();
  return <aside aria-label="Workspace" className="workspace-rail ui-theme-scope" data-settings-open={settingsOpen} data-collapsed={collapsed || undefined}>
    <header className="workspace-rail-header">
      <h2><AppLockup /></h2>
      <div className="workspace-rail-actions">
        <Tooltip side={collapsed ? "right" : "bottom"} content={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
          <IconButton variant="ghost" size="sm" label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title="" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)} icon={<PanelLeft aria-hidden className="size-4" />} />
        </Tooltip>
        <NotificationsPopover state={notificationRail.state} open={open} onOpenChange={notificationRail.changeOpen} show={show} onShow={setShow} notice={inbox.notice}
          onReadAll={notificationRail.onReadAll} onClear={notificationRail.onClear} onClearAll={() => notificationRail.onClearAll(show)} onOpen={notificationRail.onOpenItem} onControl={(id, control) => { void notificationRail.onControl(id, control); }} canAct={notificationRail.canAct} canClear={notificationRail.canClear} />
        <RailSearch data={searchData} workflows={workflows} startKey={start && shortcutLabel(start).toUpperCase()} onAction={onSearchAction} onWorkflow={onSelect} onResult={onSearch} />
      </div>
    </header>
    <div className="workspace-rail-body">
      <WorkflowRail workflows={workflows} counts={counts} active={active} onSelect={onSelect} collapsed={collapsed} onStart={onStartRun} canStart={canStartRun} />
    </div>
    <footer className="workspace-rail-footer">
      {account && <div className="workspace-rail-profile" title={collapsed ? [account.name, account.email].filter(Boolean).join(" · ") : account.email}><span aria-hidden className="workspace-rail-avatar">{account.initials}</span>
        <span className="workspace-rail-profile-text"><strong>{account.name}</strong>{account.email !== undefined && <small>{account.email}</small>}</span></div>}
      <div className="workspace-rail-icons">
        <span className="workspace-rail-icon-group">
          <Tooltip side="right" content="Settings"><IconButton id={SETTINGS_GEAR_ID} variant="ghost" size="sm" label="Settings" title="" onClick={onSettings} icon={<Settings aria-hidden className="size-4" />} /></Tooltip>
          <Tooltip side="right" content="Log out"><IconButton className="hub-logout" variant="ghost" size="sm" label="Log out" title="" onClick={onLogout} icon={<LogOut aria-hidden className="size-4" />} /></Tooltip>
        </span>
        <span className="workspace-rail-icon-group">{sessionControls}</span>
      </div>
    </footer>
  </aside>;
});
