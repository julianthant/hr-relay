import type { ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import type { WorkflowSourcePolicy } from "../app/workflow-sources.js";
import type { ActivityBrowse, ActivityDrilldownData } from "../surfaces/activity/activity-drilldown-model.js";
import type { SettingsRead } from "./settings-read-model.js";

export type BrowseRequest = { request: object; resource: SettingsRead<ActivityPopulationSelection>; selection: ActivityPopulationSelection | undefined; browse: string; sources: WorkflowSourcePolicy };
export type SettledBrowse = { request: BrowseRequest; result: ActivityDrilldownData };

function sameBrowseScope(previous: BrowseRequest, current: BrowseRequest): boolean {
  return previous.request === current.request && previous.resource === current.resource && previous.sources === current.sources;
}
export function retainedBrowse(settled: SettledBrowse | undefined, current: BrowseRequest, browse: ActivityBrowse | null): boolean {
  if (settled?.result.state !== "loaded" || current.selection === undefined || settled.request.selection !== current.selection
    || browse === null || !sameBrowseScope(settled.request, current)) return false;
  const previous = JSON.parse(settled.request.browse) as ActivityBrowse | null;
  return previous !== null && browse.run === undefined && previous.run === undefined && browse.metric === previous.metric && browse.workflow === previous.workflow;
}
export function sameBrowseSelection(previous: BrowseRequest, current: BrowseRequest): boolean {
  return sameBrowseScope(previous, current) && previous.browse === current.browse;
}
export function rememberRefusal(previous: SettledBrowse | undefined, next: SettledBrowse): SettledBrowse | undefined {
  const same = previous !== undefined && sameBrowseSelection(previous.request, next.request);
  if (next.result.state === "loaded") return same ? undefined : previous;
  return same ? previous : next;
}
