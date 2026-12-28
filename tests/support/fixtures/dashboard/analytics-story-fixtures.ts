import { useCallback, useMemo } from "react";
import type { ActivityReportHook } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { activityDrilldown } from "../../../../src/dashboard/surfaces/activity/activity-drilldown-model.js";
import { ACTIVITY_SAMPLE_RANGE, activitySample, useSampleSection, type ActivitySampleState } from "./activity-sample.js";

export const ANALYTICS_STORY_TODAY = "2026-09-26";
export const ANALYTICS_STORY_RANGE = `${ACTIVITY_SAMPLE_RANGE.from}..${ACTIVITY_SAMPLE_RANGE.to}`;

export const LONG_LOG_PATH = {
  workflowLabel: "Person lookup for academic employees with concurrent appointments across multiple departments, campuses and medical centers",
  subject: "Morrow-Rivera, Bea Alexandra María Chen 王小明 · Visiting Scholar and Research Associate · Department of Environmental Sciences" +
    " · Joint appointment with the Center for Marine Research and the Institute for Coastal Studies · Emergency contact form and signed oath",
  wrappedSubject: "Morrow-Rivera, Bea Alexandra María Chen 王小明 · Visiting Scholar and Research Associate · Department of Environmental Sciences" +
    " · Joint appointment with the Center for Marine Research and the Institute for Coastal Studies" +
    " · 環境科學系訪問學者 海洋研究中心聯合聘任 沿海研究所研究員 國際學者服務處 緊急聯絡人表格 已簽署宣誓文件" +
    " 就業資格驗證 部門核准紀錄 人力資源審核完成 主管簽名確認 學術人事資料更新 聘用日期核對" +
    " 聯合聘任期間確認 研究計畫工作分配 薪資帳戶資料核對 簽證文件審查",
};
const LONG_LOG_SUBJECTS = new Map([["activity-sample-29", LONG_LOG_PATH.subject], ["activity-sample-30", LONG_LOG_PATH.wrappedSubject]]);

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
    const browsed = useMemo(() => {
      if (browse === null || data.state !== "loaded" || !data.report.runs || browsePending) return undefined;
      const result = activityDrilldown(data.report.runs, browse);
      if (scenario !== "long-name" || result.state !== "loaded" || !result.run) return result;
      const subject = LONG_LOG_SUBJECTS.get(result.run.id);
      if (subject === undefined) return result;
      const { workflowLabel } = LONG_LOG_PATH;
      return { ...result, workflowLabel, run: { ...result.run, workflowLabel, subject } };
    }, [browse, data]);
    const exportCsv = useCallback((): ReturnType<ReturnType<ActivityReportHook>["exportCsv"]> =>
      options.export === "never" ? new Promise(() => undefined) : Promise.reject(new Error("The export did not complete.")), []);
    const workflows = useSampleSection(periods?.workflows, scenario, held);
    const assistant = useSampleSection(periods?.assistant, scenario, held);
    return { data, workflows, assistant, ...(browsed === undefined ? {} : { browse: browsed }),
      pending: held || browsePending, reading: held, exportReady: !held && !browsePending, notice, exportCsv };
  };
}
