import { inboxMessage, type InboxWiring } from "../../state/inbox-wiring-adapter.js";
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import { AppLockup } from "./app-lockup.js";
import { LogOut, PanelLeft, Settings, type LucideIcon } from "lucide-react";
import { IconButton, Tooltip } from "../../ds/ui.js";
import { useToasts } from "../../ds/primitives/toast-model.js";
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

type WorkspaceRailWorkflows = Readonly<{
  workflows: readonly WorkflowCatalogEntry[]; counts?: readonly WorkflowCountWire[] | undefined; active: string;
  onSelect: (id: string) => void; onStart: (id: string) => void; canStart: (id: string) => boolean;
}>;
type WorkspaceRailProfile = Readonly<{
  account?: { name: string; initials: string; email?: string | undefined } | undefined; onSettings: () => void; onLogout: () => void; sessionControls: ReactNode;
}>;

function RailButton({ label, icon: Icon, side = "right", ...button }: { label: string; icon: LucideIcon; side?: "right" | "bottom" } & Omit<ComponentProps<typeof IconButton>, "label" | "icon">) {
  return <Tooltip side={side} content={label}><IconButton {...button} variant="ghost" size="sm" label={label} title="" icon={<Icon aria-hidden className="size-4" />} /></Tooltip>;
}

export const WorkspaceRail = memo(function WorkspaceRail({ rail, profile, settingsOpen, inbox, onOpenNotification, searchData, onSearch, onSearchAction }: {
  rail: WorkspaceRailWorkflows; profile: WorkspaceRailProfile;
  settingsOpen: boolean;
  inbox: InboxWiring;
  searchData: NavbarData;
  onSearchAction: (action: PaletteAction) => void;
  onSearch: (result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => void;
  onOpenNotification: (destination: NotificationDestination, opened: () => void, refused: (message: string) => void) => void;
}) {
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
        <RailButton side={collapsed ? "right" : "bottom"} label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)} icon={PanelLeft} />
        <NotificationsPopover state={notificationRail.state} notice={inbox.notice} view={{ open, onOpenChange: notificationRail.changeOpen, show, onShow: setShow }}
          actions={{ onReadAll: notificationRail.onReadAll, onClear: notificationRail.onClear, onClearAll: () => notificationRail.onClearAll(show), onOpen: notificationRail.onOpenItem,
            onControl: (id, control) => { void notificationRail.onControl(id, control); }, canAct: notificationRail.canAct, canClear: notificationRail.canClear }} />
        <RailSearch data={searchData} workflows={rail.workflows} startKey={start && shortcutLabel(start).toUpperCase()} onAction={onSearchAction} onWorkflow={rail.onSelect} onResult={onSearch} />
      </div>
    </header>
    <div className="workspace-rail-body">
      <WorkflowRail {...rail} collapsed={collapsed} />
    </div>
    <footer className="workspace-rail-footer">
      {account && <div className="workspace-rail-profile" title={collapsed ? [account.name, account.email].filter(Boolean).join(" · ") : account.email}><span aria-hidden className="workspace-rail-avatar">{account.initials}</span>
        <span className="workspace-rail-profile-text"><strong>{account.name}</strong>{account.email !== undefined && <small>{account.email}</small>}</span></div>}
      <div className="workspace-rail-icons">
        <span className="workspace-rail-icon-group">
          <RailButton id={SETTINGS_GEAR_ID} label="Settings" onClick={onSettings} icon={Settings} />
          <RailButton className="hub-logout" label="Log out" onClick={onLogout} icon={LogOut} />
        </span>
        <span className="workspace-rail-icon-group">{sessionControls}</span>
      </div>
    </footer>
  </aside>;
});
