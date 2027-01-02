import { createContext, useCallback, useContext, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { z } from "zod";
import { QueueMemberSelectionSchema } from "../../../models/dashboard/projection.js";
import { RunIdSchema, FailureIdSchema } from "../../../rules/identity/ids.js";
import { RerunValuesRequestSchema } from "../../../models/dashboard/rerun-values.js";
import type { AppRouteState } from "./url-state.js";
import { ActivitySortDirectionSchema, ActivityMetricSchema, ActivitySortColumnSchema } from "../../../models/dashboard/activity-browse.js";
import { DailyRecordsViewSchema } from "../../../models/dashboard/daily-records.js";
import { AssistantQueueFilterSchema } from "../../../models/dashboard/assistant.js";

const period = z.string().length(22).refine(value => {
  const [from, to] = value.split("..");
  return from <= to && z.iso.date().safeParse(from).success && z.iso.date().safeParse(to).success;
});
const choice = z.union([z.literal(""), period]);
const identity = z.string().max(200);
const stage = z.enum(["Input", "Steps", "Start"]);
const retiredViewKeys = ["bumpScope", "bumpSelection", "bumpReview", "preflightScope", "capabilitiesQuery", "spreadsheetsView"];
export const ViewRouteCoordinatesSchema = z.object({
  queueMember: QueueMemberSelectionSchema.optional(),
  logFailure: z.strictObject({ runId: RunIdSchema, failureId: FailureIdSchema }).optional(),
  workflow: identity.optional(), preview: identity.nullable().optional(), mockRun: identity.optional(), records: identity.optional(),
  launchRerun: RerunValuesRequestSchema.extend({ label: identity.optional(), traceId: identity.optional() }).optional(), launchServed: identity.optional(), launchWorkflow: identity.optional(), launchSource: identity.optional(), launchStage: stage.optional(), launchCustomize: z.boolean().optional(),
  reviewPages: z.record(identity, z.number().int().min(0).max(10000)).refine(value => Object.keys(value).length <= 200).optional(),
  queueOpen: z.array(identity).max(200).optional(),
  queueFilter: z.array(AssistantQueueFilterSchema).max(12).optional(), queueSort: z.enum(["attention", "newest", "oldest", "longest"]).optional(), queueOrder: z.enum(["newest", "oldest", "longest"]).optional(),
  queueGroup: z.union([z.enum(["none", "status", "run-type", "started-by"]), z.templateLiteral(["fact:", z.string().min(1).max(200)])]).optional(),

  workerWorkflow: identity.optional(), sessions: z.boolean().optional(), addWorkers: z.boolean().optional(),
  search: z.boolean().optional(), searchQuery: z.string().max(500).optional(), settingsQuery: z.string().max(500).optional(),
  spreadsheetImport: z.boolean().optional(), spreadsheetMapping: identity.optional(), spreadsheetImportView: z.enum(["mapping", "preview", "columns"]).optional(), spreadsheetType: identity.nullable().optional(),
  spreadsheetImportSheet: identity.optional(), spreadsheetImportColumnPage: z.number().int().min(0).max(100000).optional(),
  spreadsheetTab: z.enum(["registered", "types"]).optional(), spreadsheetQuery: z.string().max(500).optional(), spreadsheet: identity.nullable().optional(),
  dailyRecords: DailyRecordsViewSchema.optional(),
  spreadsheetSheet: identity.optional(), spreadsheetPage: z.number().int().min(0).max(100000).optional(), spreadsheetRowsQuery: z.string().max(500).optional(), spreadsheetColumnPage: z.number().int().min(0).max(100000).optional(),
  explorerSource: z.object({ field: identity, step: z.number().int().min(1).max(10000), form: identity.optional() }).optional(), explorerWorkflow: identity.optional(), explorerOpen: z.record(z.string().max(200), z.boolean()).refine(value => Object.keys(value).length <= 200).optional(),
  keyboardQuery: z.string().max(500).optional(),
  activityPeriods: z.strictObject({ workflows: choice, assistant: choice }).optional(),
  activityOrigin: z.strictObject({ section: z.enum(["Runs", "Workflows"]), period }).optional(),
  activityFilters: z.strictObject({ runs: identity.optional(), workflows: identity.optional() }).optional(),
  activityBrowse: z.object({ metric: ActivityMetricSchema, workflow: identity.optional(),
    page: z.number().int().min(0).max(100000), run: identity.optional(), query: z.string().max(500).optional(),
    sort: z.object({ column: ActivitySortColumnSchema, direction: ActivitySortDirectionSchema }).strict().optional() }).strict().nullable().optional(),
  activityPreview: z.enum(['normal', 'empty', 'incomplete', 'loading', 'unavailable']).optional(),
}).strict();
export type ViewRoute = z.infer<typeof ViewRouteCoordinatesSchema>;

export const ViewRouteSchema = z.preprocess(decoded => {
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)
    || !retiredViewKeys.some(key => Object.hasOwn(decoded, key))) return decoded;
  const coordinates = { ...decoded };
  for (const key of retiredViewKeys) Reflect.deleteProperty(coordinates, key);
  return coordinates;
}, ViewRouteCoordinatesSchema).transform(view => {
  if (view.activityBrowse) delete view.activityBrowse.query;
  return view;
});

export const LAUNCH_CLEARED: Readonly<Partial<ViewRoute>> = Object.freeze({
  launchRerun: undefined, launchServed: undefined, launchWorkflow: undefined, launchSource: undefined, launchStage: undefined, launchCustomize: undefined,
});
export function routeWithWorkflow(route: AppRouteState, workflow: string | undefined): AppRouteState {
  return !workflow || route.viewInvalid || route.view?.workflow !== undefined ? route : { ...route, view: { ...route.view, workflow } };
}
export function routeWithoutLaunch(route: AppRouteState): AppRouteState {
  const returning = route.settingsFrom === "run" ? { settings: undefined, settingsTarget: undefined, settingsFrom: undefined } : {};
  return { ...route, ...returning, start: false, view: route.view === undefined ? undefined : { ...route.view, ...LAUNCH_CLEARED } };
}
export type RouteSetter = (next: AppRouteState | ((current: AppRouteState) => AppRouteState), mode?: "push" | "replace") => void;
export interface ViewNavigation { readonly view: ViewRoute; readonly start: boolean; setStart(this: void, open: boolean): void; update(this: void, patch: Partial<ViewRoute>, mode?: "push" | "replace"): void }
export const ViewNavigationContext = createContext<ViewNavigation | undefined>(undefined);

export function parseViewRoute(value: string | null): ViewRoute | null {
  if (value === null) return {};
  if (value.length > 16000) return null;
  try { const result = ViewRouteSchema.safeParse(JSON.parse(value)); return result.success ? result.data : null; }
  catch { return null; }
}

export function useViewState<K extends keyof ViewRoute>(key: K, initial: Exclude<ViewRoute[K], undefined> | (() => Exclude<ViewRoute[K], undefined>), mode?: "push" | "replace"): [Exclude<ViewRoute[K], undefined>, Dispatch<SetStateAction<Exclude<ViewRoute[K], undefined>>>];
export function useViewState<K extends keyof ViewRoute>(key: K, initial: ViewRoute[K] | (() => ViewRoute[K]), mode?: "push" | "replace"): [ViewRoute[K], Dispatch<SetStateAction<ViewRoute[K]>>];
export function useViewState<K extends keyof ViewRoute>(key: K, initial: ViewRoute[K] | (() => ViewRoute[K]), mode: "push" | "replace" = "push"): [ViewRoute[K], Dispatch<SetStateAction<ViewRoute[K]>>] {
  const navigation = useContext(ViewNavigationContext);
  const [local, setLocal] = useState(initial);
  const value = navigation === undefined ? local : navigation.view[key] === undefined ? local : navigation.view[key];
  const current = useRef({ navigation, value });
  current.current = { navigation, value };
  const set = useCallback<Dispatch<SetStateAction<ViewRoute[K]>>>(next => {
    const owner = current.current.navigation;
    if (owner === undefined) { setLocal(next); return; }
    const previous = current.current.value;
    const resolved = typeof next === "function" ? next(previous) : next;
    if (Object.is(resolved, previous)) return;
    current.current.value = resolved;
    owner.update({ [key]: resolved }, mode);
  }, [key, mode]);
  return [value, set];
}

export function useViewNavigation(): ViewNavigation | undefined { return useContext(ViewNavigationContext); }
