import { RunDetailSectionSchema } from "../../../models/dashboard/primitives.js";
import { PROFILE_ONBOARDING_ROUTE_KEY } from "../../../models/profiles/public-profile.js";
import { parseViewRoute, ViewRouteCoordinatesSchema, type ViewRoute } from "./view-route-model.js";
import { parseArchiveFolderRoute, parseArchiveBrowse, type ArchiveBrowseState } from "./archive-route-model.js";

export type ArchiveView = "runs" | "versions";
import type { ShellViewSelection } from "../../surfaces/shell/top-bar-model.js";
import { parseCatalogView, type CatalogView } from "../../surfaces/settings/catalog/row-catalog-model.js";
import { SETTINGS_UI_CATALOG_SECTION_ID } from "../../surfaces/settings/settings-model.js";

export interface AppRouteState {
  readonly view?: ViewRoute;
  readonly viewInvalid?: boolean;
  readonly day?: string;
  readonly run?: string;
  readonly section?: string;
  readonly start: boolean;
  readonly onboardingSetup?: "fast" | "duo";
  readonly onboarding?: "login" | "signup" | "duo" | "ready";
  readonly intake?: string;
  readonly explore?: string;
  readonly catalog?: string;
  readonly catalogView?: CatalogView;
  readonly archive?: string;
  readonly archiveView?: ArchiveView;
  readonly archiveDashboard?: string;
  readonly archiveWorkflow?: string;
  readonly archiveBrowse?: ArchiveBrowseState;
  readonly archiveBrowseInvalid?: boolean;
  readonly activity?: string;
  readonly settings?: string;
  readonly settingsTarget?: string;
  readonly settingsFrom?: "run";
}

export function parseRoute(search: string): AppRouteState {
  const params = new URLSearchParams(search);
  const onboarding = params.get(PROFILE_ONBOARDING_ROUTE_KEY);
  const setup = params.get("onboardingSetup");
  const day = params.get("day");
  const run = params.get("run");
  const section = params.get("section");
  const intake = params.get("intake");
  const explore = params.get("explore");
  const catalog = params.get("catalog");
  const catalogView = params.get("catalogView");
  const activity = params.get("activity");
  const settings = params.get("settings");
  const route: { -readonly [Key in keyof AppRouteState]: AppRouteState[Key] } = { start: params.get("start") === "1" };
  if (setup === "fast" || setup === "duo") route.onboardingSetup = setup;
  else if (setup !== null) route.viewInvalid = true;
  if (onboarding === "login" || onboarding === "signup" || onboarding === "duo" || onboarding === "ready") route.onboarding = onboarding;
  else if (onboarding !== null) route.viewInvalid = true;
  const view = parseViewRoute(params.get("view"));
  if (view === null) route.viewInvalid = true;
  else if (Object.keys(view).length) route.view = view;
  const activityPreview = params.get('activityPreview');
  if (activityPreview !== null) {
    const preview = ViewRouteCoordinatesSchema.shape.activityPreview.safeParse(activityPreview);
    if (!preview.success) route.viewInvalid = true;
    else route.view = { ...route.view, activityPreview: preview.data };
  }
  if (day !== null) route.day = day;
  if (run !== null && run.length > 0) route.run = run;
  if (section !== null && RunDetailSectionSchema.safeParse(section).success) route.section = section;
  if (intake !== null && intake.length > 0) route.intake = intake;
  if (explore !== null && explore.length > 0) route.explore = explore;
  if (catalog !== null && settings === SETTINGS_UI_CATALOG_SECTION_ID) {
    route.catalog = catalog;
    const parsedCatalogView = parseCatalogView(catalogView);
    if (parsedCatalogView !== undefined) route.catalogView = parsedCatalogView;
  }
  if (activity !== null) route.activity = activity;
  if (settings !== null) {
    route.settings = settings;
    const target = params.get("settingsTarget");
    if (target !== null && target.length > 0 && target.length <= 200) route.settingsTarget = target;
    if (params.get("settingsFrom") === "run" && route.start) route.settingsFrom = "run";
  }
  return route;
}

export function routeToSearch(route: AppRouteState): string {
  const params = new URLSearchParams();
  if (route.onboardingSetup !== undefined) params.set("onboardingSetup", route.onboardingSetup);
  if (route.onboarding !== undefined) params.set(PROFILE_ONBOARDING_ROUTE_KEY, route.onboarding);
  if (route.day !== undefined) params.set("day", route.day);
  if (route.run !== undefined) params.set("run", route.run);
  if (route.section !== undefined) params.set("section", route.section);
  if (route.start) params.set("start", "1");
  if (route.intake !== undefined) params.set("intake", route.intake);
  if (route.explore !== undefined) params.set("explore", route.explore);
  if (route.catalog !== undefined && route.settings === SETTINGS_UI_CATALOG_SECTION_ID) {
    params.set("catalog", route.catalog);
    if (route.catalogView !== undefined) params.set("catalogView", route.catalogView);
  }
  if (route.archive !== undefined) {
    params.set("archive", route.archive);
    if (route.archiveView !== undefined) params.set("archiveView", route.archiveView);
    if (route.archiveBrowse !== undefined) {
      const encoded = JSON.stringify(route.archiveBrowse);
      if (parseArchiveBrowse(encoded) === null) throw new Error("Archive browsing state exceeds its route bounds.");
      params.set("archiveBrowse", encoded);
    }
    if (route.archiveDashboard !== undefined && route.archiveWorkflow !== undefined) {
      if (parseArchiveFolderRoute(route.archiveDashboard, route.archiveWorkflow) === null) throw new Error("Archive folder route exceeds its bounds.");
      params.set("archiveDashboard", route.archiveDashboard);
      params.set("archiveWorkflow", route.archiveWorkflow);
    }
  }
  if (route.activity !== undefined) params.set("activity", route.activity);
  if (route.settings !== undefined) {
    params.set("settings", route.settings);
    if (route.settingsTarget !== undefined) params.set("settingsTarget", route.settingsTarget);
    if (route.settingsFrom !== undefined) params.set("settingsFrom", route.settingsFrom);
  }
  if (route.view !== undefined) {
    const view = parseViewRoute(JSON.stringify(route.view));
    if (view === null) throw new Error("VIEW_ROUTE_INVALID");
    if (Object.keys(view).length > 0) params.set("view", JSON.stringify(view));
  }
  const query = params.toString();
  return query.length === 0 ? "" : `?${query}`;
}

export function routeForCrossDateSearchResult(
  route: AppRouteState,
  result: { readonly runId: string; readonly partitionDay: string },
): AppRouteState {
  return {
    ...route,
    day: result.partitionDay,
    run: result.runId,
    section: undefined,
    start: false,
    intake: undefined,
    explore: undefined,
    catalog: undefined,
    catalogView: undefined,
    archive: undefined,
    archiveView: undefined,
    archiveDashboard: undefined,
    archiveWorkflow: undefined, archiveBrowse: undefined, archiveBrowseInvalid: undefined,
    activity: undefined,
    settings: undefined, settingsTarget: undefined, settingsFrom: undefined,
  };
}

export function routeAdvancesHistory(next: AppRouteState, currentSearch: string): boolean {
  return routeToSearch(next) !== currentSearch;
}

export type ActiveTakeover =
  | "settings"
  | "intake"
  | "archive"
  | "activity"
  | "explore"
  | "none";

export function activeTakeover(route: AppRouteState): ActiveTakeover {
  if (route.settings !== undefined) return "settings";
  if (route.intake !== undefined) return "intake";
  if (route.archive !== undefined) return "archive";
  if (route.activity !== undefined) return "activity";
  if (route.explore !== undefined) return "explore";
  return "none";
}

export function shellViewOf(takeover: ActiveTakeover): ShellViewSelection {
  switch (takeover) {
    case "explore": return "explorer";
    case "activity": return "activity";
    case "none": return "queue";
    case "archive":
    case "settings":
    case "intake": return "none";
  }
}

export function routeWithoutTakeovers(route: AppRouteState): AppRouteState {
  return { ...route, intake: undefined, explore: undefined, archive: undefined, archiveView: undefined,
    archiveDashboard: undefined, archiveWorkflow: undefined, archiveBrowse: undefined, archiveBrowseInvalid: undefined,
    activity: undefined, settings: undefined, settingsTarget: undefined, settingsFrom: undefined, catalog: undefined, catalogView: undefined };
}
