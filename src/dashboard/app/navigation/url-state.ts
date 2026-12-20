import { RunDetailSectionSchema } from "../../../models/dashboard/primitives.js";
import { PROFILE_ONBOARDING_ROUTE_KEY } from "../../../models/profiles/public-profile.js";
import { parseViewRoute, ViewRouteCoordinatesSchema, type ViewRoute } from "./view-route-model.js";
import { parseArchiveFolderRoute, parseArchiveBrowse, type ArchiveBrowseState } from "./archive-route-model.js";
import type { ShellViewSelection } from "../../surfaces/shell/top-bar-model.js";
import { parseCatalogView, type CatalogView } from "../../surfaces/settings/catalog/row-catalog-model.js";
import { SETTINGS_UI_CATALOG_SECTION_ID } from "../../surfaces/settings/settings-model.js";

type ArchiveView = "runs" | "versions";

export interface AppRouteState {
  readonly view?: ViewRoute;
  readonly viewInvalid?: boolean;
  readonly day?: string;
  readonly run?: string;
  readonly section?: string;
  readonly start: boolean;
  readonly onboardingSetup?: "fast" | "duo";
  readonly onboarding?: "setup" | "duo" | "ready";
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

type MutableRoute = { -readonly [Key in keyof AppRouteState]: AppRouteState[Key] };

const filled = (value: string | null): string | undefined => value === null || value.length === 0 ? undefined : value;

function parseOnboarding(params: URLSearchParams, route: MutableRoute): void {
  const setup = params.get("onboardingSetup"), onboarding = params.get(PROFILE_ONBOARDING_ROUTE_KEY);
  if (setup === "fast" || setup === "duo") route.onboardingSetup = setup;
  else if (setup !== null) route.viewInvalid = true;
  if (onboarding === "setup" || onboarding === "duo" || onboarding === "ready") route.onboarding = onboarding;
  else if (onboarding !== null && onboarding !== "login" && onboarding !== "signup") route.viewInvalid = true;
}

function parseView(params: URLSearchParams, route: MutableRoute): void {
  const view = parseViewRoute(params.get("view"));
  if (view === null) route.viewInvalid = true;
  else if (Object.keys(view).length) route.view = view;
  const activityPreview = params.get("activityPreview");
  if (activityPreview === null) return;
  const preview = ViewRouteCoordinatesSchema.shape.activityPreview.safeParse(activityPreview);
  if (!preview.success) route.viewInvalid = true;
  else route.view = { ...route.view, activityPreview: preview.data };
}

function parseRun(params: URLSearchParams, route: MutableRoute): void {
  const day = params.get("day"), run = filled(params.get("run")), section = params.get("section"), intake = filled(params.get("intake"));
  if (day !== null) route.day = day;
  if (run !== undefined) route.run = run;
  if (section !== null && RunDetailSectionSchema.safeParse(section).success) route.section = section;
  if (intake !== undefined) route.intake = intake;
}

function parseCatalog(params: URLSearchParams, route: MutableRoute): void {
  const catalog = params.get("catalog");
  if (catalog === null || params.get("settings") !== SETTINGS_UI_CATALOG_SECTION_ID) return;
  route.catalog = catalog;
  const catalogView = parseCatalogView(params.get("catalogView"));
  if (catalogView !== undefined) route.catalogView = catalogView;
}

function parseSettings(params: URLSearchParams, route: MutableRoute): void {
  const settings = params.get("settings");
  if (settings === null) return;
  route.settings = settings;
  const target = filled(params.get("settingsTarget"));
  if (target !== undefined && target.length <= 200) route.settingsTarget = target;
  if (params.get("settingsFrom") === "run" && route.start) route.settingsFrom = "run";
}

export function parseRoute(search: string): AppRouteState {
  const params = new URLSearchParams(search);
  const route: MutableRoute = { start: params.get("start") === "1" };
  parseOnboarding(params, route);
  parseView(params, route);
  parseRun(params, route);
  const explore = filled(params.get("explore")), activity = params.get("activity");
  if (explore !== undefined) route.explore = explore;
  parseCatalog(params, route);
  if (activity !== null) route.activity = activity;
  parseSettings(params, route);
  return route;
}

function setPresent(params: URLSearchParams, entries: Readonly<Record<string, string | undefined>>): void {
  for (const [key, value] of Object.entries(entries)) if (value !== undefined) params.set(key, value);
}

function setArchive(params: URLSearchParams, route: AppRouteState): void {
  if (route.archive === undefined) return;
  setPresent(params, { archive: route.archive, archiveView: route.archiveView });
  if (route.archiveBrowse !== undefined) {
    const encoded = JSON.stringify(route.archiveBrowse);
    if (parseArchiveBrowse(encoded) === null) throw new Error("Archive browsing state exceeds its route bounds.");
    params.set("archiveBrowse", encoded);
  }
  if (route.archiveDashboard !== undefined && route.archiveWorkflow !== undefined) {
    if (parseArchiveFolderRoute(route.archiveDashboard, route.archiveWorkflow) === null) throw new Error("Archive folder route exceeds its bounds.");
    setPresent(params, { archiveDashboard: route.archiveDashboard, archiveWorkflow: route.archiveWorkflow });
  }
}

function setView(params: URLSearchParams, route: AppRouteState): void {
  if (route.view === undefined) return;
  const view = parseViewRoute(JSON.stringify(route.view));
  if (view === null) throw new Error("VIEW_ROUTE_INVALID");
  if (Object.keys(view).length > 0) params.set("view", JSON.stringify(view));
}

export function routeToSearch(route: AppRouteState): string {
  const params = new URLSearchParams();
  setPresent(params, { onboardingSetup: route.onboardingSetup, [PROFILE_ONBOARDING_ROUTE_KEY]: route.onboarding, day: route.day, run: route.run,
    section: route.section, start: route.start ? "1" : undefined, intake: route.intake, explore: route.explore });
  if (route.catalog !== undefined && route.settings === SETTINGS_UI_CATALOG_SECTION_ID) setPresent(params, { catalog: route.catalog, catalogView: route.catalogView });
  setArchive(params, route);
  setPresent(params, { activity: route.activity });
  if (route.settings !== undefined) setPresent(params, { settings: route.settings, settingsTarget: route.settingsTarget, settingsFrom: route.settingsFrom });
  setView(params, route);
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
