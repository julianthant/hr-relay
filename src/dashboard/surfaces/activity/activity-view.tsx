import { useState, type Ref } from "react";
import { BarChart3 } from "lucide-react";
import { Spinner, Button, EmptyState, FailureNotice } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { useReportRetryFocus } from "../shared/report-retry-focus-model.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import type { ActivityDrilldownData, ActivityBrowse, ActivitySelectionHandler } from './activity-drilldown-model.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityDateRange } from "./activity-model.js";
import { analyticsPeriodLabel, finished, type AnalyticsData } from "./analytics-model.js";
import { AnalyticsSections, AnalyticsToolbar } from "./analytics-view.js";
import { useCsvExport, type ActivitySummary, type ActivityViewState, type CsvExport } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

type ActivityPeriod = Readonly<{ range: ActivityDateRange; today: string; onRange: (range: ActivityDateRange) => void }>;
type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData }>;

type ReportBodyProps = Readonly<{
  data: ActivityViewState; range: ActivityDateRange; workflow: string; held: boolean; pending: boolean; blocked: boolean;
  browsing?: ActivityBrowsing; onRetry?: () => void; retryAction?: Ref<HTMLButtonElement>;
}>;

function ReportContent({ data, range, workflow, held, pending, blocked, browsing, onRetry, retryAction }: ReportBodyProps) {
  if (data.state === "loading") return <ActivitySkeleton />;
  if (data.state !== "loaded") return onRetry ? <FailureNotice sentence="Couldn't load Analytics." action={{ label: "Retry", onClick: onRetry, ref: retryAction }} />
    : <p role="alert" className="m-0 text-body text-ui-danger">{data.reason}</p>;
  if (browsing?.selection) return <ActivityDrilldown report={data.report} selection={browsing.selection} onSelection={browsing.onSelection}
    browse={browsing.browse} pending={pending} blocked={blocked} onRetry={onRetry} />;
  if (noRuns(data.report.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden className="size-6 text-ui-muted" />} title="No runs in this period" description={held ? analyticsPeriodLabel(data.report.range) : "Pick another period to see how your workflows are going."} />;
  return <AnalyticsSections data={data.report.analytics} range={held ? data.report.range : range} workflow={workflow} openRunsLocked={held}
    onOpenRuns={browsing && data.report.runs ? (metric, id) => browsing.onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined} />;
}

function ReportBody(props: ReportBodyProps) {
  const scope = JSON.stringify([props.range, props.browsing?.selection]);
  const focus = useReportRetryFocus(scope, props.data.state === "unavailable" ? "failed" : props.data.state === "loading" ? "loading" : "ready", props.onRetry);
  return <div ref={focus.region} tabIndex={-1} role="group" aria-label="Analytics results" onBlur={focus.cancel} className={`min-w-0 ${dsFocus}`} aria-busy={props.data.state === "loading" || props.pending || props.held || undefined}>
    <ReportContent {...props} retryAction={focus.action} onRetry={props.onRetry && (props.data.state === "loaded" ? props.onRetry : focus.run)} />
  </div>;
}

function ReportToolbar({ period: { range, today, onRange }, reading, loaded, held, workflow, onWorkflow, locked, csv }: Readonly<{
  period: ActivityPeriod; reading: boolean; loaded?: ActivitySummary;
  held: boolean; workflow: string; onWorkflow: (workflow: string) => void; locked: boolean; csv: CsvExport;
}>) {
  const disabled = !loaded || noRuns(loaded.analytics) || locked || csv.exporting;
  return <AnalyticsToolbar range={range} shown={held && loaded ? loaded.range : range} reading={reading} today={today} onRange={onRange}
    workflows={loaded ? loaded.analytics.workflows : []} workflow={workflow} onWorkflow={onWorkflow}
    exportButton={<span className="flex items-center gap-2">
      <Button variant="secondary" aria-busy={csv.exporting || undefined} disabled={disabled}
        icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button>
    </span>} />;
}

function ReportNotices({ error, notice }: Readonly<{ error?: string; notice?: string }>) {
  return <>
    {error !== undefined && <p role="alert" className="m-0 text-body text-ui-danger">{error}</p>}
    {notice && <p role="status" className="m-0 text-body text-ui-secondary">{notice}</p>}
  </>;
}

function reportFacts(data: ActivityViewState, range: ActivityDateRange, chosen: string, blocked: boolean) {
  const loaded = data.state === "loaded" ? data.report : undefined;
  const workflow = !loaded || chosen === "all" || loaded.analytics.workflows.some(row => row.id === chosen) ? chosen : "all";
  const held = !!loaded && blocked && (loaded.range.from !== range.from || loaded.range.to !== range.to);
  return { loaded, workflow, held };
}

function browseTarget(loaded: ActivitySummary | undefined, browsing: ActivityBrowsing | undefined) {
  return loaded && browsing?.selection ? { report: loaded, selection: browsing.selection, onSelection: browsing.onSelection } : undefined;
}

export function ActivityView({ data, period, browsing, onExport, onRetry, notice, pending = false, reading = false, blocked = false }: {
  data: ActivityViewState; period: ActivityPeriod; browsing?: ActivityBrowsing; onRetry?: () => void;
  onExport?: (format: "csv" | "xlsx") => void | Promise<void>; notice?: string;
  pending?: boolean; reading?: boolean; blocked?: boolean;
}) {
  const [chosen, setWorkflow] = useState("all");
  const { range } = period;
  const { loaded, workflow, held } = reportFacts(data, range, chosen, blocked);
  const csv = useCsvExport(data, onExport);
  const target = browseTarget(loaded, browsing);
  const browse = browsing?.browse;
  const hideNotice = !!target && browse?.state === "unavailable";
  return <section aria-label="Analytics report" className="settings-reference-page settings-data-section ui-theme-scope text-ui-primary">
    {target && <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browse} />}
    {!target && <ReportToolbar period={period} reading={reading} loaded={loaded} held={held}
      workflow={workflow} onWorkflow={setWorkflow} locked={pending || blocked || !onExport} csv={csv} />}
    <ReportNotices error={csv.error} notice={loaded && !hideNotice ? notice : undefined} />
    <ReportBody data={data} range={range} workflow={workflow} held={held} pending={pending} blocked={blocked} browsing={browsing} onRetry={onRetry} />
  </section>;
}
