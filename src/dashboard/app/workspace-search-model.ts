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
const NO_ROWS: WorkspaceRows["queueRows"] = [];

export function useWorkspaceSearch({ commandScope: { client, epoch }, catalog: { harness, workflows }, dayView: { today, day, problem }, rows: { queueRows }, route, labelOf }: SearchInput) {
  const harnessSearch = (harness?.useSearch ?? noHarnessSearch)({ today, day, unavailable: problem, rows: queueRows, workflowLabel: labelOf });
  const enabled = harnessSearch === undefined && route.view?.search === true;
  const searchedRows = enabled ? queueRows : NO_ROWS;
  const queue = useMemo(() => new Map(searchedRows.map(row => [String(row.runId), row])), [searchedRows]);
  const served = useSearchWiring({ client, enabled, query: route.view?.searchQuery ?? "", today, epoch, workflows, queue });
  const { sheets, unavailable } = useLibrarySheets(client, enabled, epoch);
  return useMemo(() => harnessSearch !== undefined ? { ...harnessSearch, sheets: harness?.paletteSheets }
    : { ...served, sheets, sheetsUnavailable: unavailable }, [harnessSearch, harness, served, sheets, unavailable]);
}

export function useSearchActions({ openStart }: WorkspaceLaunch, { openSettings, leaveSettings }: WorkspaceNavigation, openNotification: ReturnType<typeof useNotificationOpening>) {
  const onSearchAction = useCallback((action: PaletteAction, spreadsheet?: string, close?: () => void) => {
    if (action === "spreadsheets") return leaveSettings(() => {
      close?.();
      openSettings("spreadsheets", undefined, spreadsheet);
    });
    if (action === "start") openStart();
    else if (action === "settings") openSettings();
    else openSettings(action === "analytics" ? "activity" : action);
  }, [openStart, openSettings, leaveSettings]);
  const onSearch = useCallback((result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => {
    if (!result.destination) return refused("Cannot open this run");
    openNotification(result.destination, opened, refused);
  }, [openNotification]);
  return { onSearchAction, onSearch };
}
