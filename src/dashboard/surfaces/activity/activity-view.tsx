import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type MouseEventHandler, type Ref, type RefObject } from "react";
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
type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData; owner?: object }>;

type ReportBodyProps = Readonly<{
  data: ActivityViewState; range: ActivityDateRange; workflow: string; held: boolean; pending: boolean; blocked: boolean;
  browsing?: ActivityBrowsing; onRetry?: () => void; reading?: boolean;
}>;

function ReportPopulation({ data, range, workflow, held, browsing, onRetry, retryAction }: Omit<ReportBodyProps, "onRetry"> & {
  retryAction?: Ref<HTMLButtonElement>; onRetry?: MouseEventHandler<HTMLButtonElement>;
}) {
  if (data.state === "loading") return <ActivitySkeleton />;
  if (data.state !== "loaded") return onRetry ? <FailureNotice sentence="Couldn't load Analytics." action={{ label: "Retry", onClick: onRetry, ref: retryAction }} />
    : <p role="alert" className="m-0 text-body text-ui-danger">{data.reason}</p>;
  if (noRuns(data.report.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden className="size-6 text-ui-muted" />} title="No runs in this period" description={held ? analyticsPeriodLabel(data.report.range) : "Pick another period to see how your workflows are going."} />;
  return <AnalyticsSections data={data.report.analytics} range={held ? data.report.range : range} workflow={workflow} openRunsLocked={held}
    onOpenRuns={browsing && data.report.runs ? (metric, id) => browsing.onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined} />;
}

function ReportBody({ toolbarFocused, ...props }: ReportBodyProps & { toolbarFocused: RefObject<boolean> }) {
  const { browsing, data, onRetry } = props;
  const scope = JSON.stringify([props.range, browsing?.selection]);
  const focus = useReportRetryFocus(scope, data.state === "loaded", onRetry, { owner: browsing?.owner, reading: props.reading });
  const { action, identity, region } = focus;
  const toolbarRecovery = useRef<typeof identity | undefined>(undefined);
  const attachRetry = useCallback((node: HTMLButtonElement | null) => {
    if (node !== null) toolbarRecovery.current = undefined;
    return action(node);
  }, [action]);
  const retry: MouseEventHandler<HTMLButtonElement> = event => {
    toolbarRecovery.current = identity;
    focus.run(event);
  };
  const hasRuns = data.state === "loaded" && browsing?.selection != null;
  useLayoutEffect(() => {
    const restore = toolbarFocused.current && toolbarRecovery.current === identity;
    toolbarFocused.current = false;
    if (data.state === "loaded" || toolbarRecovery.current !== identity) toolbarRecovery.current = undefined;
    if (hasRuns && restore && document.activeElement === document.body) {
      region.current?.focus({ preventScroll: true });
    }
  });
  const population = focus.joining ? <ActivitySkeleton /> : <ReportPopulation {...props} retryAction={attachRetry} onRetry={onRetry && retry} />;
  return <section ref={region} tabIndex={-1} aria-label="Analytics results" onBlur={focus.cancel}
    className={`min-w-0 ${dsFocus}`} aria-busy={focus.joining || data.state === "loading" || props.pending || props.held || undefined}>
    {browsing?.selection ? <ActivityDrilldown report={data.state === "loaded" ? data.report : undefined}
      selection={browsing.selection} onSelection={browsing.onSelection} browse={browsing.browse}
      pending={props.pending} blocked={props.blocked} onRetry={onRetry}>{population}</ActivityDrilldown> : population}
  </section>;
}

function ReportToolbar({ period: { range, today, onRange }, reading, loaded, held, workflow, onWorkflow, locked, csv, toolbarFocus }: Readonly<{
  period: ActivityPeriod; reading: boolean; loaded?: ActivitySummary;
  held: boolean; workflow: string; onWorkflow: (workflow: string) => void; locked: boolean; csv: CsvExport; toolbarFocus?: ComponentProps<typeof AnalyticsToolbar>["toolbarFocus"];
}>) {
  const disabled = !loaded || noRuns(loaded.analytics) || locked || csv.exporting;
  return <AnalyticsToolbar toolbarFocus={toolbarFocus} range={range} shown={held && loaded ? loaded.range : range} reading={reading} today={today} onRange={onRange}
    workflows={loaded ? loaded.analytics.workflows : []} workflow={workflow} onWorkflow={onWorkflow}
    exportButton={<span className="flex items-center gap-2">
      <Button variant="secondary" aria-busy={csv.exporting || undefined} disabled={disabled}
        icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button>
    </span>} />;
}

function ReportNotices({ error, notice, blocked, reading }: Readonly<{ error?: string; notice?: string; blocked: boolean; reading: boolean }>) {
  const refused = blocked && !reading;
  return <>
    {error !== undefined && <p role="alert" className="m-0 text-body text-ui-danger">{error}</p>}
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

function reportNotice(loaded: ActivitySummary | undefined, hasBrowseTarget: boolean, browse: ActivityDrilldownData | undefined, notice: string | undefined) {
  if (hasBrowseTarget && browse?.state === "unavailable") return undefined;
  return loaded ? notice : undefined;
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
  const toolbarFocused = useRef(false);
  const workflowMenu = useRef<HTMLDivElement>(null);
  const temporaryToolbar = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      const active = document.activeElement;
      toolbarFocused.current = node.contains(active) || workflowMenu.current?.contains(active) === true;
    };
  }, []);
  const browse = browsing?.browse;
  return <section aria-label="Analytics report" className="settings-reference-page settings-data-section ui-theme-scope text-ui-primary">
    {target && <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browse} />}
    {!target && <ReportToolbar toolbarFocus={browsing?.selection ? { row: temporaryToolbar, menu: workflowMenu } : undefined}
      period={period} reading={reading} loaded={loaded} held={held} workflow={workflow} onWorkflow={setWorkflow}
      locked={pending || blocked || !onExport} csv={csv} />}
    <ReportNotices error={csv.error} notice={reportNotice(loaded, !!target, browse, notice)} blocked={blocked} reading={reading || pending} />
    <ReportBody toolbarFocused={toolbarFocused} data={data} range={range} workflow={workflow} held={held} pending={pending} blocked={blocked} reading={reading} browsing={browsing} onRetry={onRetry} />
  </section>;
}
