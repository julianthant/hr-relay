import { activityFailureText } from "../../state/activity-browse.js";
import { useActivityWiring, type ActivityClient } from "../../state/activity-wiring-adapter.js";
import { WORKFLOW_SOURCES, type WorkflowSourcePolicy } from "../../app/workflow-sources.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { useMemo, useState, type ReactNode } from "react";
import { FailureNotice, PageHeading } from "../../ds/ui.js";
import { activityRangeValue, parseActivityRange, type ActivityDateRange } from "./activity-model.js";
import { ActivityView } from "./activity-view.js";
import { useViewNavigation } from "../../app/navigation/view-route-model.js";
import { useBrowseSelection, usePeriods, type ChangeRange, type Section } from "./activity-route-model.js";
import type { ActivityDrilldownData, ActivitySelectionHandler } from './activity-drilldown-model.js';
import type { ActivityViewState } from './activity-view-model.js';

const EXPORT_FAILED = "Could not export report";

function exportFailureText(error: unknown): string {
  const text = activityFailureText(error);
  return text === ERROR_CATALOG.DASHBOARD_READ_FAILED.text ? EXPORT_FAILED : text;
}

export interface ActivityReportWiring {
  readonly screenData?: ActivityViewState;
  readonly data: ActivityViewState;
  readonly browse?: ActivityDrilldownData;
  readonly pending: boolean;
  readonly reading?: boolean;
  readonly exportReady: boolean;
  readonly notice: string;
  readonly owner?: object;
  readonly workflows?: Omit<ReturnType<typeof useActivityWiring>["workflows"], "owner" | "screenData"> & { owner?: object };
  readonly assistant?: ReturnType<typeof useActivityWiring>["assistant"] | ActivityReportWiring["workflows"];
  readonly authoritativeBrowse?: boolean;
  readonly exportCsv: (signal?: AbortSignal) => ReturnType<ActivityClient["exportActivityPopulationCsv"]>;
}
export type ActivityReportHook = (...inputs: Parameters<typeof useActivityWiring>) => ActivityReportWiring;

function currentBrowse(wire: ActivityReportWiring) {
  if (wire.screenData && wire.screenData.state !== "loaded") return null;
  return wire.browse ?? (wire.authoritativeBrowse ? null : undefined);
}

function missingCalendar(refusal: string | undefined, today: string) {
  return refusal && parseActivityRange("", today).refusal;
}

function allWaiting(periods: ReturnType<typeof usePeriods>, drilling: boolean) {
  return drilling || periods.workflows.waiting && periods.assistant.waiting;
}

export function ActivityReport({ range, onRange, routed = false, hold, client, today = "", useReport = useActivityWiring, workflowSources = WORKFLOW_SOURCES, openingDay }: {
  range: string; onRange: ChangeRange; routed?: boolean; hold?: ReactNode; client?: ActivityClient; today?: string;
  useReport?: ActivityReportHook; workflowSources?: WorkflowSourcePolicy; openingDay?: string;
}) {
  const periods = usePeriods(range, today, onRange, { routed, checking: hold !== undefined });
  const [notice, setNotice] = useState<{ scope: object; text: string }>();
  const { selection, setSelection, setQuery } = useBrowseSelection();
  const navigation = useViewNavigation();
  const { source: origin, request, enabled } = periods.primary(!!selection);
  const resolved = useMemo(() => ({ from: request.from, to: request.to, refusal: request.refusal }), [request.from, request.to, request.refusal]);
  const wire = useReport(client, resolved, selection, { sources: workflowSources, enabled, attempt: request.attempt, periods, openingDay });
  const scope = useMemo(() => ({ client, owner: wire.owner, from: resolved.from, to: resolved.to }), [client, wire.owner, resolved.from, resolved.to]);
  const select = (section: "Runs" | "Workflows"): ActivitySelectionHandler => (next, mode = "push") => {
    const ready = section === "Workflows" && wire.workflows ? !wire.workflows.blocked : wire.exportReady;
    if (!ready && next !== null && (selection === null || next.run !== undefined)) return;
    setQuery(next?.query);
    const coordinates = next && { ...next };
    if (coordinates) delete coordinates.query;
    const dates = section === "Workflows" ? periods.workflows : resolved;
    const activityOrigin = next ? selection ? periods.origin : { section, period: activityRangeValue(dates) } : undefined;
    if (navigation) navigation.update({ activityBrowse: coordinates, activityOrigin }, mode);
    else {
      periods.setOrigin(activityOrigin);
      setSelection(coordinates);
    }
  };
  const onExport = (format: "csv" | "xlsx") => {
    if (format !== "csv") {
      setNotice({ scope, text: EXPORT_FAILED });
      return;
    }
    setNotice(undefined);
    return wire.exportCsv().then(download => {
      const url = URL.createObjectURL(new Blob([download.bytes], { type: download.mediaType }));
      const link = document.createElement("a");
      link.href = url;
      link.download = download.filename;
      link.click();
      window.setTimeout(URL.revokeObjectURL.bind(URL, url), 1000);
    }, error => setNotice({ scope, text: exportFailureText(error) }));
  };
  const badRange = { state: "unavailable" as const, reason: "Choose a valid date range" };
  if (request.waiting && allWaiting(periods, !!selection)) return <>{hold}</>;
  if (missingCalendar(resolved.refusal, today)) {
    return <section aria-label="Analytics report" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section">
      <PageHeading title="Analytics" />
      <FailureNotice form="row" sentence={badRange.reason} />
    </section>;
  }
  const periodFor = (section: Section, dates: typeof request) => ({
    range: dates, today, hold: dates.waiting ? hold : undefined, onRetry: dates.refusal ? undefined : periods.retry(dates),
    onRange: (next: ActivityDateRange) => {
      if (section === "Runs") setNotice(undefined);
      if (selection && !routed) select("Runs")(null);
      periods.change(origin?.section ?? section, next);
    },
  });
  const period = { ...periodFor("Runs", request),
    workflows: { ...periodFor("Workflows", periods.workflows), result: wire.workflows, onSelection: select("Workflows") },
    assistant: { ...periodFor("Assistant", periods.assistant), result: wire.assistant },
  };
  return <ActivityView data={resolved.refusal ? badRange : wire.screenData ?? wire.data} onRetry={period.onRetry} period={period}
    browsing={{ selection, onSelection: select("Runs"), browse: currentBrowse(wire), owner: scope }}
    pending={wire.pending} reading={wire.reading} blocked={!wire.exportReady}
    onExport={wire.exportReady ? onExport : undefined}
    notice={wire.notice} exportNotice={notice?.scope === scope ? notice.text : undefined}
  />;
}
