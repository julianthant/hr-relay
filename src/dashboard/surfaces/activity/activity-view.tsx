import { useRef, useState } from "react";
import { BarChart3 } from "lucide-react";
import { Spinner, Button, EmptyState, FailureNotice } from "../../ds/ui.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import type { ActivityDrilldownData, ActivityBrowse, ActivitySelectionHandler } from './activity-drilldown-model.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityDateRange } from "./activity-model.js";
import { analyticsPeriodLabel, finished, type AnalyticsData } from "./analytics-model.js";
import { AnalyticsSections, AnalyticsToolbar } from "./analytics-view.js";
import type { ActivitySummary, ActivityViewState } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

type ReportBodyProps = Readonly<{
  data: ActivityViewState; range: ActivityDateRange; workflow: string; held: boolean; pending: boolean; blocked: boolean;
  browse?: ActivityDrilldownData; selection?: ActivityBrowse | null; onSelection?: ActivitySelectionHandler; onRetry?: () => void;
}>;

function ReportContent({ data, range, workflow, held, pending, blocked, browse, selection, onSelection, onRetry }: ReportBodyProps) {
  if (data.state === "loading") return <ActivitySkeleton />;
  if (data.state !== "loaded") return onRetry ? <FailureNotice sentence="Couldn't load Analytics." action={{ label: "Retry", onClick: onRetry }} />
    : <p role="alert" className="m-0 text-body text-ui-danger">{data.reason}</p>;
  if (selection && onSelection) return <ActivityDrilldown report={data.report} selection={selection} onSelection={onSelection} browse={browse} pending={pending} blocked={blocked} onRetry={onRetry} />;
  if (noRuns(data.report.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden className="size-6 text-ui-muted" />} title="No runs in this period" description={held ? analyticsPeriodLabel(data.report.range) : "Pick another period to see how your workflows are going."} />;
  return <AnalyticsSections data={data.report.analytics} range={held ? data.report.range : range} workflow={workflow} openRunsLocked={held} onOpenRuns={onSelection && data.report.runs ? (metric, id) => onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined} />;
}

function ReportBody(props: ReportBodyProps) {
  return <div className="min-w-0" aria-busy={props.data.state === "loading" || props.pending || props.held || undefined}>
    <ReportContent {...props} />
  </div>;
}

type CsvExport = Readonly<{ exporting: boolean; error?: string; exportCsv: () => Promise<void> }>;

function ReportToolbar({ range, today, onRange, reading, loaded, held, workflow, onWorkflow, locked, csv }: Readonly<{
  range: ActivityDateRange; today: string; onRange: (range: ActivityDateRange) => void; reading: boolean; loaded?: ActivitySummary;
  held: boolean; workflow: string; onWorkflow: (workflow: string) => void; locked: boolean; csv: CsvExport;
}>) {
  const disabled = !loaded || noRuns(loaded.analytics) || locked || csv.exporting;
  return <AnalyticsToolbar range={range} shown={held && loaded ? loaded.range : range} reading={reading} today={today} onRange={onRange}
    workflows={loaded ? loaded.analytics.workflows : []} workflow={workflow} onWorkflow={onWorkflow}
    exportButton={<span className="flex items-center gap-2"><Button variant="secondary" aria-busy={csv.exporting || undefined} disabled={disabled} icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button></span>} />;
}

function ReportNotices({ error, notice }: Readonly<{ error?: string; notice?: string }>) {
  return <>
    {error !== undefined && <p role="alert" className="m-0 text-body text-ui-danger">{error}</p>}
    {notice && <p role="status" className="m-0 text-body text-ui-secondary">{notice}</p>}
  </>;
}

function useCsvExport(data: ActivityViewState, onExport: ((format: "csv" | "xlsx") => void | Promise<void>) | undefined): CsvExport {
  const [exporting, setExporting] = useState<object>();
  const [exportError, setExportError] = useState<{ report: ActivityViewState; reason: string }>();
  const latest = useRef(data); latest.current = data;
  const requestRef = useRef<object | undefined>(undefined);
  const exportCsv = async () => {
    if (!onExport || data.state !== 'loaded' || requestRef.current) return;
    const report = data; const request = {}; requestRef.current = request; setExporting(request); setExportError(undefined);
    try { await onExport('csv'); }
    catch { if (requestRef.current === request && latest.current === report) setExportError({ report, reason: 'CSV export unavailable. Try again from this report.' }); }
    finally { if (requestRef.current === request) { requestRef.current = undefined; setExporting(undefined); } }
  };
  return { exporting: !!exporting, error: exportError?.report === data ? exportError.reason : undefined, exportCsv };
}

function reportFacts(data: ActivityViewState, range: ActivityDateRange, chosen: string, blocked: boolean) {
  const loaded = data.state === "loaded" ? data.report : undefined;
  const workflow = !loaded || chosen === "all" || loaded.analytics.workflows.some(row => row.id === chosen) ? chosen : "all";
  const held = !!loaded && blocked && (loaded.range.from !== range.from || loaded.range.to !== range.to);
  return { loaded, workflow, held };
}

function browseTarget(loaded: ActivitySummary | undefined, selection: ActivityBrowse | null | undefined, onSelection: ActivitySelectionHandler | undefined) {
  return loaded && selection && onSelection ? { report: loaded, selection, onSelection } : undefined;
}

export function ActivityView({ data, range, today, onRange, onExport, onRetry, notice, selection, onSelection, browse, pending = false, reading = false, blocked = false }: {
  data: ActivityViewState; range: ActivityDateRange; today: string;
  onRange: (range: ActivityDateRange) => void; onRetry?: () => void;
  onExport?: (format: "csv" | "xlsx") => void | Promise<void>; notice?: string;
  browse?: ActivityDrilldownData; pending?: boolean; reading?: boolean; blocked?: boolean;
  selection?: ActivityBrowse | null; onSelection?: ActivitySelectionHandler;
}) {
  const [chosen, setWorkflow] = useState("all");
  const { loaded, workflow, held } = reportFacts(data, range, chosen, blocked);
  const csv = useCsvExport(data, onExport);
  const target = browseTarget(loaded, selection, onSelection);
  const hideNotice = !!target && browse?.state === "unavailable";
  return <section aria-label="Analytics report" className="settings-reference-page settings-data-section ui-theme-scope text-ui-primary">
    {target && <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browse} />}
    {!target && <ReportToolbar range={range} today={today} onRange={onRange} reading={reading} loaded={loaded} held={held}
      workflow={workflow} onWorkflow={setWorkflow} locked={pending || blocked || !onExport} csv={csv} />}
    <ReportNotices error={csv.error} notice={loaded && !hideNotice ? notice : undefined} />
    <ReportBody data={data} range={range} workflow={workflow} held={held} pending={pending} blocked={blocked} browse={browse} selection={selection} onSelection={onSelection} onRetry={onRetry} />
  </section>;
}
