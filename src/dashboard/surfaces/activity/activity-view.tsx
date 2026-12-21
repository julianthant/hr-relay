import { useState, type ComponentProps, type MouseEventHandler, type Ref } from "react";
import { BarChart3 } from "lucide-react";
import { Spinner, Button, EmptyState, FailureNotice } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import { activityDrilldownReadState, type ActivityDrilldownData, type ActivityBrowse, type ActivitySelectionHandler } from './activity-drilldown-model.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityDateRange } from "./activity-model.js";
import { analyticsPeriodLabel, finished, type AnalyticsData } from "./analytics-model.js";
import { AnalyticsSections, AnalyticsToolbar } from "./analytics-view.js";
import { useActivityPopulationFocus, useCsvExport, type ActivitySummary, type ActivityViewState, type CsvExport } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

type ActivityPeriod = Readonly<{ range: ActivityDateRange; today: string; onRange: (range: ActivityDateRange) => void }>;
type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null; owner?: object }>;
type ReportFocus = ReturnType<typeof useActivityPopulationFocus>["focus"];

type ReportBodyProps = Readonly<{
  data: ActivityViewState; range: ActivityDateRange; workflow: string; held: boolean; pending: boolean; blocked: boolean;
  browsing?: ActivityBrowsing; onRetry?: () => void; refresh?: ComponentProps<typeof ActivityDrilldown>["refresh"];
}>;

function ReportPopulation({ data, range, workflow, held, blocked, browsing, onRetry, retryAction }: Omit<ReportBodyProps, "onRetry"> & {
  retryAction?: Ref<HTMLButtonElement>; onRetry?: MouseEventHandler<HTMLButtonElement>;
}) {
  if (data.state === "loading") return <ActivitySkeleton />;
  if (data.state !== "loaded") return onRetry ? <FailureNotice sentence="Couldn't load Analytics." action={{ label: "Retry", onClick: onRetry, ref: retryAction }} />
    : <p role="alert" className="m-0 text-body text-ui-danger">{data.reason}</p>;
  if (noRuns(data.report.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden className="size-6 text-ui-muted" />} title="No runs in this period" description={held ? analyticsPeriodLabel(data.report.range) : "Pick another period to see how your workflows are going."} />;
  const openRunsState = held ? "held-period" : blocked ? "unavailable" : "current";
  return <AnalyticsSections data={data.report.analytics} range={held ? data.report.range : range} workflow={workflow} openRunsState={openRunsState}
    onOpenRuns={browsing && data.report.runs ? (metric, id) => browsing.onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined} />;
}

function renderSummaryRefusal(reason: string | undefined, focus: ReportFocus, onRetry: ReportBodyProps["onRetry"]) {
  if (reason === undefined || focus.joining) return null;
  return <div className="mb-3 flex items-center gap-3">
    <p role="alert" className="m-0 text-body text-ui-secondary">Couldn't load Analytics. {reason}</p>
    {onRetry && <Button ref={focus.action} size="sm" variant="secondary" onClick={focus.run}>Retry</Button>}
  </div>;
}

function ReportBody({ focus, ...props }: ReportBodyProps & { focus: ReportFocus }) {
  const { browsing, data, onRetry } = props;
  const summaryRefusal = browsing?.selection ? undefined : props.refresh?.reason;
  const population = focus.joining && data.state !== "loaded" ? <ActivitySkeleton />
    : <ReportPopulation {...props} retryAction={focus.action} onRetry={onRetry && focus.run} />;
  return <section ref={focus.attachRegion} tabIndex={-1} aria-label="Analytics results" onBlur={focus.cancel}
    className={`min-w-0 ${dsFocus}`} aria-busy={focus.joining || data.state === "loading" || props.pending || props.held || undefined}>
    {renderSummaryRefusal(summaryRefusal, focus, onRetry)}
    {browsing?.selection ? <ActivityDrilldown report={data.state === "loaded" ? data.report : undefined}
      selection={browsing.selection} onSelection={browsing.onSelection} browse={browsing.browse}
      pending={props.pending} blocked={props.blocked} onRetry={onRetry} refresh={props.refresh}>{population}</ActivityDrilldown> : population}
  </section>;
}

function ReportToolbar({ period: { range, today, onRange }, reading, loaded, held, workflow, onWorkflow, csv, toolbarFocus }: Readonly<{
  period: ActivityPeriod; reading: boolean; loaded?: ActivitySummary;
  held: boolean; workflow: string; onWorkflow: (workflow: string) => void; csv: CsvExport; toolbarFocus?: ComponentProps<typeof AnalyticsToolbar>["toolbarFocus"];
}>) {
  return <AnalyticsToolbar toolbarFocus={toolbarFocus} range={range} shown={held && loaded ? loaded.range : range} reading={reading} today={today} onRange={onRange}
    workflows={loaded ? loaded.analytics.workflows : []} workflow={workflow} onWorkflow={onWorkflow}
    exportButton={<span className="flex items-center gap-2">
      <Button variant="secondary" aria-busy={csv.exporting || undefined} aria-disabled={csv.disabled || undefined}
        className="aria-disabled:pointer-events-none aria-disabled:opacity-45"
        icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button>
    </span>} />;
}

function ReportNotices({ error, notice, exportNotice, blocked, reading }: Readonly<{ error?: string; notice?: string; exportNotice?: string; blocked: boolean; reading: boolean }>) {
  const refused = blocked && !reading;
  return <>
    {error !== undefined && <p role="alert" className="m-0 text-body text-ui-danger">{error}</p>}
    {exportNotice && <p role="status" className="m-0 text-body text-ui-secondary">{exportNotice}</p>}
    {notice && <p role={refused ? "alert" : "status"} className="m-0 text-body text-ui-secondary">{refused ? "Couldn't load Analytics. " : ""}{notice}</p>}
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

function reportNotices({ data, target, browse, notice, blocked, busy }: {
  data: ActivityViewState; target: boolean; browse?: ActivityDrilldownData | null; notice?: string; blocked: boolean; busy: boolean;
}) {
  if (data.state !== "loaded" || (target && browse?.state === "unavailable")) return {};
  if (!target && data.populationRefusal !== undefined) return { reason: data.populationRefusal };
  if (target && blocked && !busy && (browse === null || activityDrilldownReadState(browse).ready)) return { reason: notice };
  return { notice };
}

function canExportReport(data: ActivityViewState, range: ActivityDateRange, busy: boolean, blocked: boolean) {
  return !busy && !blocked && data.state === "loaded" && data.populationRefusal === undefined
    && data.report.range.from === range.from && data.report.range.to === range.to && !noRuns(data.report.analytics);
}

export function ActivityView({ data, period, browsing, onExport, onRetry, notice, exportNotice, pending = false, reading = false, blocked = false }: {
  data: ActivityViewState; period: ActivityPeriod; browsing?: ActivityBrowsing; onRetry?: () => void;
  onExport?: (format: "csv" | "xlsx") => void | Promise<void>; notice?: string; exportNotice?: string;
  pending?: boolean; reading?: boolean; blocked?: boolean;
}) {
  const [chosen, setWorkflow] = useState("all");
  const { range } = period;
  const { loaded, workflow, held } = reportFacts(data, range, chosen, blocked);
  const busy = reading || pending;
  const exportAction = canExportReport(data, range, busy, blocked) ? onExport : undefined;
  const csv = useCsvExport(data, exportAction);
  const target = browseTarget(loaded, browsing);
  const { browse, owner, selection } = browsing ?? {};
  const messages = reportNotices({ data, target: !!target, browse, notice, blocked, busy });
  const { focus, toolbarFocus } = useActivityPopulationFocus(JSON.stringify([range, selection]), {
    loaded: loaded !== undefined, showRuns: target !== undefined, owner, reading, refusal: messages.reason, onRetry,
  });
  return <section aria-label="Analytics report" className="settings-reference-page settings-data-section ui-theme-scope text-ui-primary">
    {target && <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browse} />}
    {!target && <ReportToolbar toolbarFocus={selection ? toolbarFocus : undefined}
      period={period} reading={reading} loaded={loaded} held={held} workflow={workflow} onWorkflow={setWorkflow}
      csv={csv} />}
    <ReportNotices error={csv.error} exportNotice={loaded ? exportNotice : undefined}
      notice={messages.notice} blocked={blocked} reading={busy} />
    <ReportBody focus={focus} data={data} range={range} workflow={workflow} held={held} pending={pending} blocked={blocked} browsing={browsing}
      onRetry={onRetry} refresh={{ reason: messages.reason, reading, owner }} />
  </section>;
}
