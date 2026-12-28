import { useCallback, useMemo } from "react";
import type { ActivityReportHook } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityDrilldown } from "../../../../src/dashboard/surfaces/activity/activity-drilldown-model.js";
import { ACTIVITY_SAMPLE_RANGE, activitySample, useSampleSection, type ActivitySampleState } from "./activity-sample.js";

export const ANALYTICS_STORY_TODAY = "2026-09-26";
export const ANALYTICS_STORY_RANGE = `${ACTIVITY_SAMPLE_RANGE.from}..${ACTIVITY_SAMPLE_RANGE.to}`;

export type AnalyticsExport = "never" | "fail";

export interface AnalyticsStoryOptions {
  readonly scenario?: ActivitySampleState;
  readonly export?: AnalyticsExport;
  readonly held?: true;
  readonly browsePending?: true;
  readonly notice?: string;
}

export function analyticsStoryReport(options: AnalyticsStoryOptions = {}): ActivityReportHook {
  const { scenario = "normal", held = false, browsePending = false, notice = "" } = options;
  return (_client, range, browse, { enabled, periods }) => {
    const data = useMemo(() => activitySample(enabled && !held ? range : ACTIVITY_SAMPLE_RANGE, scenario), [enabled, range]);
    const browsed = useMemo(() => browse === null || data.state !== "loaded" || data.report.runs === undefined || browsePending ? undefined : activityDrilldown(data.report.runs, browse), [browse, data]);
    const exportCsv = useCallback((): ReturnType<ReturnType<ActivityReportHook>["exportCsv"]> =>
      options.export === "never" ? new Promise(() => undefined) : Promise.reject(new Error("The export did not complete.")), []);
    const workflows = useSampleSection(periods?.workflows, scenario, held);
    const assistant = useSampleSection(periods?.assistant, scenario, held);
    return { data, workflows, assistant, ...(browsed === undefined ? {} : { browse: browsed }),
      pending: held || browsePending, reading: held, exportReady: !held && !browsePending, notice, exportCsv };
  };
}
