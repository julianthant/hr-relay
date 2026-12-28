import { toastSentence } from "../../ds/primitives/toast-model.js";
import { useState, useRef, useId, type RefObject } from "react";
import { BarChart3 } from "lucide-react";
import { Notice, Spinner, Button, EmptyState, FailureNotice, PageHeading } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import { type ActivityDrilldownData, type ActivityBrowse, type ActivitySelectionHandler } from './activity-drilldown-model.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityReportWiring } from "./activity.js";
import type { ActivityDateRange } from "./activity-model.js";
import { RunsDateContext, analyticsPeriodLabel, finished, type AnalyticsData } from "./analytics-model.js";
import { AnalyticsRuns, AnalyticsToolbar, AnalyticsWorkflows, AssistantCharts } from "./analytics-view.js";
import { useActivityPopulationFocus, useCsvExport, type ActivitySummary, type ActivityViewState, type CsvExport } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

type ActivityPeriod = Readonly<{ range: ActivityDateRange & { refusal?: string }; today: string; onRange: (range: ActivityDateRange) => void }>;
type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null; owner?: object }>;
type SectionPeriod = ActivityPeriod & { onRetry?: () => void; onSelection?: ActivitySelectionHandler; result?: ActivityReportWiring["assistant"] };
type Periods = ActivityPeriod & { onRetry?: () => void; workflows?: SectionPeriod; assistant?: SectionPeriod };
type Population = { data: ActivityViewState; reading: boolean; blocked: boolean; owner?: object };
type SectionName = "Runs" | "Workflows" | "Assistant";
type SectionProps = {
  results?: RefObject<HTMLElement | null>; name: SectionName; period: SectionPeriod; result: NonNullable<SectionPeriod["result"]> | Population;
  browsing?: ActivityBrowsing; pending?: boolean; notice?: string; shared?: { name: string; region: RefObject<HTMLElement | null>; retry: boolean };
};

function ReportContent({ name, loaded, period, workflow, held, blocked, usage, onSelection }: {
  name: SectionName; loaded?: ActivitySummary; period: ActivityPeriod; workflow: string; held: boolean; blocked: boolean;
  usage?: { range: ActivityDateRange; assistant: AnalyticsData["assistant"] }; onSelection?: ActivitySelectionHandler;
}) {
  const range = usage?.range ?? loaded?.range;
  const assistant = usage?.assistant ?? loaded?.analytics.assistant;
  if (name === "Assistant" && assistant && range) {
    return <AssistantCharts key={`${range.from}/${range.to}/${period.range.from}/${period.range.to}`} assistant={assistant} range={range} />;
  }
  if (!loaded) return null;
  const openRunsState = held ? "held-period" : blocked ? "unavailable" : "current";
  const onOpenRuns = onSelection && loaded.runs ? (metric: "completed" | "failed" | "outstanding", id?: string) =>
    onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined;
  if (name === "Workflows") return <AnalyticsWorkflows data={loaded.analytics} workflow={workflow} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />;
  if (noRuns(loaded.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden />} title="No runs in this period"
    description={held ? analyticsPeriodLabel(loaded.range) : undefined} />;
  return <section aria-label="Runs">
    <AnalyticsRuns requested={period.range} data={loaded.analytics} range={loaded.range} workflow={workflow} openRunsState={openRunsState} onOpenRuns={onOpenRuns} />
  </section>;
}

function sectionFacts({ result, period, browsing, notice, pending }: SectionProps) {
  const data = "data" in result ? result.data : undefined;
  const usage = "usage" in result ? result.usage : undefined;
  const loaded = data?.state === "loaded" ? data.report : undefined;
  const blocked = "blocked" in result && result.blocked;
  const shown = usage?.range ?? loaded?.range ?? period.range;
  const held = shown.from !== period.range.from || shown.to !== period.range.to;
  const target = browseTarget(loaded, browsing);
  const messages: { reason?: string; notice?: string } = data
    ? reportNotices({ data, target: !!target, browse: browsing?.browse, notice, blocked, busy: result.reading || !!pending }) : {};
  return { data, usage, loaded, blocked, shown, held, target, messages };
}

function useSection(props: SectionProps) {
  const { period: { range, onRetry }, result: { reading, owner }, browsing, shared } = props;
  const facts = sectionFacts(props);
  const { loaded, data, usage, target, messages } = facts;
  const { selection } = browsing ?? {};
  const failed = "failed" in props.result ? props.result.failed : data?.state === "unavailable" || (!selection && messages.reason !== undefined);
  const refusal = failed ? "Could not load Analytics" : messages.reason;
  const { focus, toolbarFocus } = useActivityPopulationFocus(JSON.stringify([range.from, range.to, selection]), {
    loaded: loaded ?? usage, showRuns: !!target, owner, reading, refusal, onRetry, recovery: shared?.region,
  });
  const waiting = focus.retrying || (!failed && !loaded && !usage);
  return { ...facts, focus, toolbarFocus, waiting, failed };
}

function sectionBusy(state: ReturnType<typeof useSection>, props: SectionProps) {
  return state.waiting || props.result.reading || props.pending || state.held || undefined;
}

function SharedFailure({ shared, action }: {
  shared: NonNullable<SectionProps["shared"]>; action: ReturnType<typeof useSection>["focus"]["action"];
}) {
  const jump = () => shared.region.current?.querySelector<HTMLButtonElement>('[role="alert"] button')?.focus();
  return <div className="flex items-center gap-2 text-body text-ui-secondary">
    <span>The report shared with {shared.name} could not load.</span>
    {shared.retry && <Button ref={action} variant="link" size="sm" aria-label={`Go to Retry in ${shared.name}`} onClick={jump}>Go to Retry</Button>}
  </div>;
}

function sectionBody(props: SectionProps, state: ReturnType<typeof useSection>, workflow: string) {
  const { name, period, browsing, shared } = props;
  const { waiting, failed, data, focus, loaded, held, blocked, usage } = state;
  if (shared && failed) return <SharedFailure shared={shared} action={focus.action} />;
  if (shared && waiting) return null;
  if (waiting) return <ActivitySkeleton />;
  if (failed && data?.state === "unavailable" && !period.onRetry) return <FailureNotice form="row" sentence={data.reason} />;
  if (failed) return <FailureNotice empty sentence="Could not load Analytics"
    action={period.onRetry && { label: "Retry", onClick: focus.run, ref: focus.action }} />;
  return <div ref={focus.attachReport} onFocusCapture={({ target }) => {
    if (target.matches(".settings-content .analytics-workflows tbody button:focus-visible")) {
      target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    }
  }}>
    <ReportContent name={name} loaded={loaded} period={period} workflow={workflow} held={held} blocked={blocked}
      usage={usage} onSelection={period.onSelection ?? browsing?.onSelection} />
  </div>;
}

function useWorkflow(loaded: ActivitySummary | undefined, held: boolean) {
  const [chosen, setWorkflow] = useState("all");
  const workflow = chosen === "all" || loaded?.analytics.workflows.some(row => row.id === chosen) ? chosen : "all";
  if (loaded && workflow !== chosen && !held) setWorkflow(workflow);
  return { workflow, setWorkflow };
}

function SectionResults(props: SectionProps) {
  const { results, name, period, result: { reading, owner }, browsing, pending } = props;
  const { range, onRetry } = period;
  const { selection, browse } = browsing ?? {};
  const state = useSection(props);
  const { loaded, held, target, shown, toolbarFocus, focus, messages, blocked } = state;
  const { workflow, setWorkflow } = useWorkflow(loaded, held || !!selection);
  const [inspected, setInspected] = useState<string | null>(null);
  if (selection && name !== "Runs") return null;
  const body = sectionBody(props, state, workflow);
  return <section aria-label={name === "Runs" ? "Runs history" : name} className="grid min-w-0 gap-4">
    {!target && name !== "Runs" && <h2 className="m-0 text-section font-medium">{name}</h2>}
    {!target && <AnalyticsToolbar section={name} period={period} shown={shown} inspected={inspected} reading={reading}
      toolbarFocus={selection ? toolbarFocus : undefined} workflows={loaded?.analytics.workflows ?? []} workflow={workflow} onWorkflow={setWorkflow} />}
    {messages.notice && <ReportNotices notice={messages.notice} />}
    {!range.refusal && <section ref={node => {
      if (results) results.current = node;
      focus.attachRegion(node);
    }} tabIndex={-1} aria-label={name === "Runs" ? "Analytics results" : `${name} results`}
      onBlur={focus.cancel} className={`min-w-0 ${dsFocus}`} aria-busy={sectionBusy(state, props)}>
      <RunsDateContext.Provider value={setInspected}>
        {browsing?.selection ? <ActivityDrilldown report={loaded} selection={browsing.selection} onSelection={browsing.onSelection} browse={browse}
          pending={pending} blocked={blocked} onRetry={onRetry} refresh={{ reason: messages.reason, reading, owner }}>{body}</ActivityDrilldown>
          : body}
      </RunsDateContext.Provider>
    </section>}
  </section>;
}

function ReportNotices({ exportFailure, notice }: Readonly<{ exportFailure?: string; notice?: string }>) {
  return <>
    {exportFailure !== undefined && <Notice tone="warning" title={toastSentence(exportFailure, "Could not export report")} />}
    {notice && <p role="status" className="m-0 text-body text-ui-secondary">{notice}</p>}
  </>;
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

function SecondarySections({ period, primary, results, browsing }: {
  period: Periods; primary: Population; results: RefObject<HTMLElement | null>; browsing?: ActivityBrowsing;
}) {
  const workflowResults = useRef<HTMLElement>(null);
  const workflows: SectionPeriod = period.workflows ?? period;
  const assistant: SectionPeriod = period.assistant ?? period;
  const runsOwner = { name: "Runs", region: results, retry: !!period.onRetry };
  const workflowOwner = { name: "Workflows", region: workflowResults, retry: !!workflows.onRetry };
  const assistantOwner = same(period, assistant) ? runsOwner : same(workflows, assistant) ? workflowOwner : undefined;
  return <>
    <SectionResults results={workflowResults} name="Workflows" period={workflows} result={workflows.result ?? primary}
      shared={same(period, workflows) ? runsOwner : undefined} browsing={browsing} />
    <SectionResults name="Assistant" period={assistant} result={assistant.result ?? primary} shared={assistantOwner} browsing={browsing} />
  </>;
}

function ExportReport({ csv, range }: { csv: CsvExport; range?: ActivityDateRange }) {
  const id = useId();
  return <div className="flex flex-wrap items-center justify-end gap-2">
    {range && <span id={id} className="text-caption tabular-nums text-ui-secondary">Full report · All workflows · {analyticsPeriodLabel(range)}</span>}
    <Button variant="secondary" aria-describedby={range ? id : undefined} aria-busy={csv.exporting || undefined} aria-disabled={csv.disabled || undefined}
      className="aria-disabled:pointer-events-none aria-disabled:opacity-45"
      icon={csv.exporting ? <span aria-hidden><Spinner /></span> : undefined} onClick={() => void csv.exportCsv()}>Export</Button>
  </div>;
}

const same = (a: ActivityPeriod, b: ActivityPeriod) => a.range.from === b.range.from && a.range.to === b.range.to;

export function ActivityView({ data, period, browsing, onExport, onRetry, notice, exportNotice, pending = false, reading = false, blocked = false }: {
  data: ActivityViewState; period: Periods; browsing?: ActivityBrowsing; onRetry?: () => void;
  onExport?: (format: "csv" | "xlsx") => void | Promise<void>; notice?: string; exportNotice?: string;
  pending?: boolean; reading?: boolean; blocked?: boolean;
}) {
  const { range } = period;
  const results = useRef<HTMLElement>(null);
  const loaded = data.state === "loaded" ? data.report : undefined;
  const csv = useCsvExport(data, canExportReport(data, range, reading || pending, blocked) ? onExport : undefined);
  const target = browseTarget(loaded, browsing);
  const primary = { data, reading, blocked, owner: browsing?.owner };
  return <section aria-label="Analytics report" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section text-ui-primary">
    {target ? <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browsing?.browse} /> :
      <PageHeading title="Analytics" actions={<ExportReport csv={csv} range={range.refusal ? undefined : loaded?.range ?? range} />} />}
    <ReportNotices exportFailure={csv.error ?? (loaded ? exportNotice : undefined)} />
    <div className="analytics-sections grid min-w-0 gap-9">
      <SectionResults results={results} name="Runs" period={{ ...period, onRetry }} result={primary} browsing={browsing} pending={pending} notice={notice} />
      <SecondarySections period={{ ...period, onRetry }} primary={primary} results={results} browsing={browsing} />
    </div>
  </section>;
}
