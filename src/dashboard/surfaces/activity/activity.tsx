import { activityFailureText } from "../../state/activity-browse.js";
import { useActivityWiring, type ActivityClient } from "../../state/activity-wiring-adapter.js";
import { WORKFLOW_SOURCES, type WorkflowSourcePolicy } from "../../app/workflow-sources.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { useMemo, useState, type ReactNode } from "react";
import { FailureNotice, PageHeading } from "../../ds/ui.js";
import { activityRangeValue, parseActivityRange, type ActivityDateRange } from "./activity-model.js";
import { ActivityView } from "./activity-view.js";
import { useViewNavigation, useViewState } from '../../app/navigation/view-route-model.js';
import type { ActivityBrowse, ActivityDrilldownData, ActivitySelectionHandler } from './activity-drilldown-model.js';
import type { ActivityViewState } from './activity-view-model.js';

const EXPORT_FAILED = "Could not export report";

function exportFailureText(error: unknown): string {
  const text = activityFailureText(error);
  return text === ERROR_CATALOG.DASHBOARD_READ_FAILED.text ? EXPORT_FAILED : text;
}

export interface ActivityReportWiring {
  readonly data: ActivityViewState; readonly browse?: ActivityDrilldownData; readonly pending: boolean; readonly reading?: boolean; readonly exportReady: boolean; readonly notice: string;
  readonly owner?: object;
  readonly authoritativeBrowse?: boolean;
  readonly exportCsv: (signal?: AbortSignal) => ReturnType<ActivityClient["exportActivityPopulationCsv"]>;
}
export type ActivityReportHook = (...inputs: Parameters<typeof useActivityWiring>) => ActivityReportWiring;

function currentBrowse(wire: ActivityReportWiring) {
  return wire.browse ?? (wire.authoritativeBrowse ? null : undefined);
}

function searchSelection(route: ActivityBrowse | null, query: string | undefined) {
  return route && query !== undefined ? { ...route, query } : route;
}

export function ActivityReport({ range, onRange, client, today = "", useReport = useActivityWiring, workflowSources = WORKFLOW_SOURCES, hold }: {
  range: string; onRange: (range: string) => void; client?: ActivityClient; today?: string; useReport?: ActivityReportHook; workflowSources?: WorkflowSourcePolicy; hold?: ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<{ scope: object; text: string }>();
  const [route, setSelection] = useViewState('activityBrowse', null);
  const [query, setQuery] = useState(route?.query);
  const selection = searchSelection(route, query);
  const navigation = useViewNavigation();
  const resolved = useMemo(() => parseActivityRange(range, today), [range, today]);
  const wire = useReport(client, resolved, selection, { sources: workflowSources, enabled: hold === undefined && !resolved.refusal, attempt });
  const scope = useMemo(() => ({ client, owner: wire.owner, from: resolved.from, to: resolved.to }), [client, wire.owner, resolved.from, resolved.to]);
  const onSelection: ActivitySelectionHandler = (next, mode = 'push') => {
    if (!wire.exportReady && next !== null && (selection === null || next.run !== undefined)) return;
    setQuery(next?.query);
    const coordinates = next && { ...next };
    if (coordinates) delete coordinates.query;
    if (navigation) navigation.update({ activityBrowse: coordinates }, mode);
    else setSelection(coordinates);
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
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, error => setNotice({ scope, text: exportFailureText(error) }));
  };
  if (hold !== undefined) return <>{hold}</>;
  const badRange = { state: "unavailable" as const, reason: "Choose a valid date range" };
  if (resolved.refusal && parseActivityRange("", today).refusal) {
    return <section aria-label="Analytics report" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section">
      <PageHeading title="Analytics" />
      <FailureNotice form="row" sentence={badRange.reason} />
    </section>;
  }
  const period = { range: resolved, today, onRange: (next: ActivityDateRange) => {
    setNotice(undefined);
    onSelection(null);
    onRange(activityRangeValue(next));
  } };
  return <ActivityView data={resolved.refusal ? badRange : wire.data} onRetry={resolved.refusal ? undefined : () => setAttempt(count => count + 1)} period={period}
    browsing={{ selection, onSelection, browse: currentBrowse(wire), owner: scope }}
    pending={wire.pending} reading={wire.reading} blocked={!wire.exportReady}
    onExport={wire.exportReady ? onExport : undefined}
    notice={wire.notice} exportNotice={notice?.scope === scope ? notice.text : undefined}
  />;
}
