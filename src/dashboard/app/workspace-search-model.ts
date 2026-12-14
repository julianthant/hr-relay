import { useCallback, useMemo } from "react";
import { useLibrarySheets, useSearchWiring } from "../state/search-wiring-adapter.js";
import type { NavbarSearchResult } from "../surfaces/shell/search/navbar-view-model.js";
import type { PaletteAction } from "../surfaces/shell/search/search-palette-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceLaunch, WorkspaceNavigation } from "./workspace-navigation-model.js";
import type { useNotificationOpening } from "./workspace-notification-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";

type SearchInput = Readonly<{ commandScope: WorkspaceScope; catalog: WorkspaceCatalog; dayView: WorkspaceDay; rows: WorkspaceRows; route: AppRouteState;
  labelOf: (workflowId: string) => string }>;

const noHarnessSearch = (): undefined => undefined;

export function useWorkspaceSearch({ commandScope: { client, epoch }, catalog: { harness, workflows }, dayView: { today, day, problem }, rows: { queueRows }, route, labelOf }: SearchInput) {
  const harnessSearch = (harness?.useSearch ?? noHarnessSearch)({ today, day, unavailable: problem, rows: queueRows, workflowLabel: labelOf });
  const enabled = harnessSearch === undefined && route.view?.search === true;
  const queue = useMemo(() => new Map(queueRows.map(row => [String(row.runId), row])), [queueRows]);
  const served = useSearchWiring({ client, enabled, query: route.view?.searchQuery ?? "", today, epoch, workflows, queue });
  const library = useLibrarySheets(client, enabled, epoch);
  return useMemo(() => harnessSearch !== undefined ? { ...harnessSearch, sheets: harness?.paletteSheets }
    : { ...served, sheets: library.sheets, sheetsUnavailable: library.unavailable }, [harnessSearch, harness, served, library]);
}

export function useSearchActions({ openStart }: WorkspaceLaunch, { openSettings }: WorkspaceNavigation, openNotification: ReturnType<typeof useNotificationOpening>) {
  const onSearchAction = useCallback((action: PaletteAction) => {
    if (action === "start") openStart();
    else if (action === "settings") openSettings();
    else openSettings(action === "analytics" ? "activity" : action);
  }, [openStart, openSettings]);
  const onSearch = useCallback((result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => {
    if (!result.destination) { refused("This run is unavailable. Refresh search and try again."); return; }
    openNotification(result.destination, opened, refused);
  }, [openNotification]);
  return { onSearchAction, onSearch };
}
