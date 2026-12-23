import type { NoticeNavigation } from "../../state/inbox-control.js";
import type { InboxWiring } from "../../state/inbox-wiring-adapter.js";
import { memo, useState, type ReactNode } from "react";
import { PanelLeft, Settings } from "lucide-react";
import { dsText } from "../../ds/theme/tokens.js";
import type { NavbarData, NavbarSearchResult } from "./search/navbar-view-model.js";
import type { PaletteAction } from "./search/search-palette-model.js";
import { shortcutLabel, useShortcutPreferences } from "../settings/navigation/keyboard-preferences-model.js";
import { RailSearch } from "./search/navbar-view.js";
import { NotificationsPopover, type NotificationsShow } from "../notifications/notifications-popover.js";
import { useNotificationAlert, useNotificationRailModel } from "../notifications/notification-rail-model.js";
import type { WorkflowCountWire } from "./shell-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { WorkflowRail } from "./workflow-rail.js";
import { useRailCollapsed } from "./workflow-rail-model.js";
import { MacSidebar } from "./mac-window.js";
import { inMacWindow } from "./mac-window-model.js";
import { RailButton } from "./rail-button.js";
import { SETTINGS_GEAR_ID } from "../settings/settings-model.js";

type WorkspaceRailWorkflows = Readonly<{
  workflows: readonly WorkflowCatalogEntry[]; counts?: readonly WorkflowCountWire[] | undefined; active: string;
  onSelect: (id: string) => void; onStart: (id: string) => void; canStart: (id: string) => boolean;
}>;
type WorkspaceRailProfile = Readonly<{
  onSettings: () => void; sessionControls: ReactNode;
}>;

export const WorkspaceRail = memo(function WorkspaceRail({ rail, profile, settingsOpen, notificationScope, inbox, onOpenNotification, searchData, onSearch, onSearchAction }: {
  rail: WorkspaceRailWorkflows; profile: WorkspaceRailProfile;
  settingsOpen: boolean;
  inbox: InboxWiring;
  notificationScope: object;
  searchData: NavbarData;
  onSearchAction: (action: PaletteAction) => void;
  onSearch: (result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => void;
  onOpenNotification: NoticeNavigation["navigate"];
}) {
  const { onSettings, sessionControls } = profile;
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState<NotificationsShow>("all");
  const onAlert = useNotificationAlert();
  const notificationRail = useNotificationRailModel({ open, onAlert, setOpen, onOpenNotification, scope: notificationScope, served: inbox });
  const start = useShortcutPreferences().bindings.start[0];
  const [collapsed, setCollapsed] = useRailCollapsed();
  const mac = inMacWindow();
  const bell = <NotificationsPopover state={notificationRail.state} notice={inbox.notice} openError={notificationRail.openError}
    view={{ open, onOpenChange: notificationRail.changeOpen, show, onShow: setShow }}
    actions={{ onReadAll: notificationRail.onReadAll, onClear: notificationRail.onClear, onClearAll: () => notificationRail.onClearAll(show), onOpen: notificationRail.onOpenItem,
      onControl: (id, control) => { void notificationRail.onControl(id, control); }, canAct: notificationRail.canAct, canClear: notificationRail.canClear }} />;
  const tiles = collapsed && !mac;
  const sidebar = <aside aria-label="Workspace" className="workspace-rail ui-theme-scope" data-settings-open={settingsOpen} data-collapsed={tiles || undefined}>
    <header className="workspace-rail-header">
      <h2 className={dsText.brand}>Relay</h2>
      <div className="workspace-rail-actions">
        {!mac && <RailButton side={collapsed ? "right" : "bottom"} label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)} icon={PanelLeft} />}
        {!(mac && collapsed) && bell}
        <RailSearch data={searchData} workflows={rail.workflows} startKey={start && shortcutLabel(start).toUpperCase()} onAction={onSearchAction} onWorkflow={rail.onSelect} onResult={onSearch} />
      </div>
    </header>
    <div className="workspace-rail-body">
      <WorkflowRail {...rail} collapsed={tiles} />
    </div>
    <footer className="workspace-rail-footer">
      <div className="workspace-rail-icons">
        <span className="workspace-rail-icon-group">
          <RailButton id={SETTINGS_GEAR_ID} label="Settings" onClick={onSettings} icon={Settings} />
        </span>
        <span className="workspace-rail-icon-group">{sessionControls}</span>
      </div>
    </footer>
  </aside>;
  return mac ? <MacSidebar hidden={collapsed} onHide={setCollapsed} bell={bell}>{sidebar}</MacSidebar> : sidebar;
});
