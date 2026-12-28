import { toastSentence } from "../../ds/primitives/toast-model.js";
import { useState, type ComponentProps, type MouseEventHandler, type Ref } from "react";
import { BarChart3 } from "lucide-react";
import { Notice, Spinner, Button, EmptyState, FailureNotice } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import { type ActivityDrilldownData, type ActivityBrowse, type ActivitySelectionHandler } from './activity-drilldown-model.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityDateRange } from "./activity-model.js";
import { RunsDateContext, analyticsPeriodLabel, finished, type AnalyticsData } from "./analytics-model.js";
import { AnalyticsSections, AnalyticsToolbar } from "./analytics-view.js";
import { useActivityPopulationFocus, useCsvExport, type ActivitySummary, type ActivityViewState, type CsvExport } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

type ActivityPeriod = Readonly<{ range: ActivityDateRange & { refusal?: string }; today: string; onRange: (range: ActivityDateRange) => void }>;
type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null; owner?: object }>;
type ReportFocus = ReturnType<typeof useActivityPopulationFocus>["focus"];

type ReportBodyProps = Readonly<{
  data: ActivityViewState; range: ActivityDateRange; workflow: string; held: boolean; pending: boolean; blocked: boolean;
  browsing?: ActivityBrowsing; onRetry?: () => void; refresh?: ComponentProps<typeof ActivityDrilldown>["refresh"];
}>;

function ReportPopulation({ data, range, workflow, held, blocked, browsing, refused, onRetry, retryAction, attachReport }: Omit<ReportBodyProps, "onRetry" | "pending" | "refresh"> & {
  refused: boolean; attachReport: Ref<HTMLDivElement>; retryAction?: Ref<HTMLButtonElement>; onRetry?: MouseEventHandler<HTMLButtonElement>;
}) {
  if (data.state === "loading") return <ActivitySkeleton />;
  if (data.state !== "loaded" && !onRetry) return <FailureNotice form="row" sentence={data.reason} />;
  if (data.state !== "loaded" || refused) return <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence="Could not load Analytics"
    {...(onRetry === undefined ? {} : { action: { label: "Retry", onClick: onRetry, ref: retryAction } })} />;
  if (noRuns(data.report.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden />} title="No runs in this period" description={held ? analyticsPeriodLabel(data.report.range) : undefined} />;
  const openRunsState = held ? "held-period" : blocked ? "unavailable" : "current";
  return <div ref={attachReport}><AnalyticsSections requested={range} data={data.report.analytics} range={held ? data.report.range : range} workflow={workflow} openRunsState={openRunsState}
    onOpenRuns={browsing && data.report.runs ? (metric, id) => browsing.onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined} /></div>;
}

function ReportBody({ focus, ...props }: ReportBodyProps & { focus: ReportFocus }) {
  const { browsing, data, onRetry } = props;
  const refused = !browsing?.selection && props.refresh?.reason !== undefined;
  const population = focus.retrying ? <ActivitySkeleton />
    : <ReportPopulation {...props} refused={refused} attachReport={focus.attachReport} retryAction={focus.action} onRetry={onRetry && focus.run} />;
  return <section ref={focus.attachRegion} tabIndex={-1} aria-label="Analytics results" onBlur={focus.cancel}
    className={`min-w-0 ${dsFocus}`} aria-busy={focus.retrying || data.state === "loading" || props.pending || props.held || undefined}>
    {browsing?.selection ? <ActivityDrilldown report={data.state === "loaded" ? data.report : undefined}
      selection={browsing.selection} onSelection={browsing.onSelection} browse={browsing.browse}
      pending={props.pending} blocked={props.blocked} onRetry={onRetry} refresh={props.refresh}>{population}</ActivityDrilldown> : population}
  </section>;
}

function ReportToolbar({ inspected, period: { range, today, onRange }, reading, loaded, held, workflow, onWorkflow, csv, toolbarFocus }: Readonly<{
  inspected: string | null; period: ActivityPeriod; reading: boolean; loaded?: ActivitySummary;
  held: boolean; workflow: string; onWorkflow: (workflow: string) => void; csv: CsvExport; toolbarFocus?: ComponentProps<typeof AnalyticsToolbar>["toolbarFocus"];
}>) {
  return <AnalyticsToolbar toolbarFocus={toolbarFocus} range={range} shown={inspected ?? (held && loaded ? loaded.range : range)} reading={reading} today={today} onRange={onRange}
    workflows={loaded ? loaded.analytics.workflows : []} workflow={workflow} onWorkflow={onWorkflow}
    exportButton={<Button variant="secondary" aria-busy={csv.exporting || undefined} aria-disabled={csv.disabled || undefined}
        className="aria-disabled:pointer-events-none aria-disabled:opacity-45"
        icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button>} />;
}

function ReportNotices({ exportFailure, notice }: Readonly<{ exportFailure?: string; notice?: string }>) {
  return <>
    {exportFailure !== undefined && <Notice tone="warning" title={toastSentence(exportFailure, "Could not export report")} />}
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

function reportNotices({ data, target, browse, notice, blocked, busy }: {
  data: ActivityViewState; target: boolean; browse?: ActivityDrilldownData | null; notice?: string; blocked: boolean; busy: boolean;
}) {
  if (data.state !== "loaded" || (target && browse?.state === "unavailable")) return {};
  if (!target && data.populationRefusal !== undefined) return { reason: data.populationRefusal };
  if (target && blocked && !busy) return { reason: notice };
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
  const [inspected, setInspected] = useState<string | null>(null);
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
    loaded, showRuns: target !== undefined, owner, reading, refusal: messages.reason, onRetry,
  });
  return <section aria-label="Analytics report" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section text-ui-primary">
    {target && <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browse} />}
    {!target && <ReportToolbar inspected={inspected} toolbarFocus={selection ? toolbarFocus : undefined}
      period={period} reading={reading} loaded={loaded} held={held} workflow={workflow} onWorkflow={setWorkflow}
      csv={csv} />}
    <ReportNotices exportFailure={csv.error ?? (loaded ? exportNotice : undefined)} notice={messages.notice} />
    <RunsDateContext.Provider value={setInspected}>
      {!range.refusal && <ReportBody focus={focus} data={data} range={range} workflow={workflow} held={held} pending={pending} blocked={blocked} browsing={browsing}
        onRetry={onRetry} refresh={{ reason: messages.reason, reading, owner }} />}
    </RunsDateContext.Provider>
  </section>;
}
