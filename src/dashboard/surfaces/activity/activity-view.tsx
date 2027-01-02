import { toastSentence } from "../../ds/primitives/toast-model.js";
import { useRef, useId, type RefObject } from "react";
import { BarChart3 } from "lucide-react";
import { Notice, Spinner, Button, EmptyState, FailureNotice, PageHeading } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { ActivityBreadcrumbs, ActivityDrilldown } from './activity-drilldown.js';
import { ActivitySkeleton } from "./activity-loading.js";
import type { ActivityDateRange } from "./activity-model.js";
import { analyticsPeriodLabel, finished, useRunsInspection, type AnalyticsData, type RunsInspection } from "./analytics-model.js";
import { AnalyticsRuns, AnalyticsToolbar, AnalyticsWorkflows, AssistantCharts } from "./analytics-view.js";
import type { Section } from "./activity-route-model.js";
import type { ActivitySelectionHandler } from "./activity-drilldown-model.js";
import {
  browseTarget, useSection, useFilters, sectionWorkflow, type ActivityBrowsing, type ActivityPeriod,
  type Periods, type Population, type SectionPeriod, type SectionProps,
} from "./activity-section-model.js";
import { useCsvExport, type ActivitySummary, type ActivityViewState, type CsvExport } from "./activity-view-model.js";

const noRuns = (analytics: AnalyticsData) => analytics.running === 0 && analytics.workflows.every(row => finished(row) === 0);

function openRunsHandler(loaded: ActivitySummary, onSelection?: ActivitySelectionHandler) {
  return onSelection && loaded.runs ? (metric: "completed" | "failed" | "outstanding", id?: string) =>
    onSelection({ metric, ...(id === undefined ? {} : { workflow: id }), page: 0 }) : undefined;
}

type AssistantUsage = { range: ActivityDateRange; assistant: AnalyticsData["assistant"] };

function assistantData(usage?: AssistantUsage, loaded?: ActivitySummary) {
  return { range: usage?.range ?? loaded?.range, assistant: usage?.assistant ?? loaded?.analytics.assistant };
}

function ReportContent({ name, loaded, period, workflow, held, blocked, usage, onSelection, inspection }: {
  name: Section; loaded?: ActivitySummary; period: ActivityPeriod; workflow: string; held: boolean; blocked: boolean;
  usage?: AssistantUsage; onSelection?: ActivitySelectionHandler; inspection: RunsInspection;
}) {
  const { range, assistant } = assistantData(usage, loaded);
  if (name === "Assistant" && assistant && range) {
    return <AssistantCharts key={`${range.from}/${range.to}/${period.range.from}/${period.range.to}`} assistant={assistant} range={range} />;
  }
  if (!loaded) return null;
  const openRunsState = held ? "held-period" : blocked ? "unavailable" : "current";
  const onOpenRuns = openRunsHandler(loaded, onSelection);
  if (name === "Workflows") return <AnalyticsWorkflows data={loaded.analytics} workflow={workflow} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />;
  if (noRuns(loaded.analytics)) return <EmptyState className="min-h-[60vh]" icon={<BarChart3 aria-hidden />} title="No runs in this period"
    description={held ? analyticsPeriodLabel(loaded.range) : undefined} />;
  return <section aria-label="Runs">
    <AnalyticsRuns key={`${loaded.range.from}/${loaded.range.to}`} data={loaded.analytics} range={loaded.range} workflow={workflow}
      openRunsState={openRunsState} onOpenRuns={onOpenRuns} inspection={inspection} />
  </section>;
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

function sectionBody(props: SectionProps, state: ReturnType<typeof useSection>, workflow: string, inspection: RunsInspection) {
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
      usage={usage} onSelection={period.onSelection ?? browsing?.onSelection} inspection={inspection} />
  </div>;
}

function sectionContent(props: SectionProps, state: ReturnType<typeof useSection>, workflow: string, inspection: RunsInspection) {
  const body = sectionBody(props, state, workflow, inspection);
  const { browsing, pending, result: { reading, owner }, period: { onRetry } } = props;
  if (!browsing?.selection) return body;
  return <ActivityDrilldown report={state.loaded} selection={browsing.selection} onSelection={browsing.onSelection} browse={browsing.browse}
    pending={pending} blocked={state.blocked} onRetry={onRetry} refresh={{ reason: state.messages.reason, reading, owner }}>{body}</ActivityDrilldown>;
}

function inspectionSource(props: SectionProps, state: ReturnType<typeof useSection>) {
  if (props.name !== "Runs" || props.browsing?.selection || props.period.range.refusal || props.period.hold !== undefined) return;
  if (props.result.reading || props.pending || state.held || state.blocked || state.waiting || state.failed) return;
  return state.loaded?.analytics;
}

function SectionResults(props: SectionProps) {
  const { results, name, period, result: { reading }, browsing } = props;
  const { range } = period;
  const selection = browsing?.selection;
  const state = useSection(props);
  const { target, shown, toolbarFocus, focus, messages, workflows } = state;
  const { workflow, setWorkflow } = sectionWorkflow(props, state.loaded);
  const inspection = useRunsInspection(inspectionSource(props, state), workflow, shown);
  if (period.hold !== undefined) return null;
  return <section aria-label={name === "Runs" ? "Runs history" : name} className="grid min-w-0 gap-4">
    {!target && <AnalyticsToolbar section={name} period={period} shown={shown} reading={reading} inspected={inspection.active?.date}
      toolbarFocus={selection ? toolbarFocus : undefined} workflows={workflows} workflow={workflow} onWorkflow={setWorkflow} />}
    {messages.notice && <ReportNotices notice={messages.notice} />}
    {!range.refusal && <section ref={node => {
      if (results) results.current = node;
      focus.attachRegion(node);
    }} tabIndex={-1} aria-label={name === "Runs" ? "Analytics results" : `${name} results`}
      onBlur={focus.cancel} className={`min-w-0 ${dsFocus}`} aria-busy={sectionBusy(state, props)}>
      {sectionContent(props, state, workflow, inspection)}
    </section>}
  </section>;
}

function ReportNotices({ exportFailure, notice }: Readonly<{ exportFailure?: string; notice?: string }>) {
  return <>
    {exportFailure !== undefined && <Notice tone="warning" title={toastSentence(exportFailure, "Could not export report")} />}
    {notice && <p role="status" className="m-0 text-body text-ui-secondary">{notice}</p>}
  </>;
}

function canExportReport(data: ActivityViewState, range: ActivityDateRange, busy: boolean, blocked: boolean) {
  return !busy && !blocked && data.state === "loaded" && data.populationRefusal === undefined
    && data.report.range.from === range.from && data.report.range.to === range.to && !noRuns(data.report.analytics);
}

function SecondarySections({ period, primary, results, browsing, filters }: {
  filters: SectionProps["filters"]; period: Periods; primary: Population; results: RefObject<HTMLElement | null>; browsing?: ActivityBrowsing;
}) {
  const workflowResults = useRef<HTMLElement>(null);
  const workflows: SectionPeriod = period.workflows ?? period;
  const assistant: SectionPeriod = period.assistant ?? period;
  const runsOwner = { name: "Runs", region: results, retry: !!period.onRetry };
  const workflowOwner = { name: "Workflows", region: workflowResults, retry: !!workflows.onRetry };
  const assistantOwner = same(period, assistant) ? runsOwner : same(workflows, assistant) ? workflowOwner : undefined;
  return <>
    <SectionResults filters={filters} results={workflowResults} name="Workflows" period={workflows} result={workflows.result ?? primary}
      shared={same(period, workflows) ? runsOwner : undefined} browsing={browsing} />
    <SectionResults filters={filters} name="Assistant" period={assistant} result={assistant.result ?? primary} shared={assistantOwner} browsing={browsing} />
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

const same = (a: ActivityPeriod, b: ActivityPeriod) => a.hold === undefined && b.hold === undefined && a.range.from === b.range.from && a.range.to === b.range.to;

function exportRange(range: ActivityPeriod["range"], loaded?: ActivitySummary) {
  return range.refusal ? undefined : loaded?.range ?? range;
}

function dateNotice(period: Periods, drilling: boolean) {
  return period.hold ?? (!drilling && (period.workflows?.hold ?? period.assistant?.hold));
}

export function ActivityView({ data, period, browsing, onExport, onRetry, notice, exportNotice, pending = false, reading = false, blocked = false }: {
  data: ActivityViewState; period: Periods; browsing?: ActivityBrowsing; onRetry?: () => void;
  onExport?: (format: "csv" | "xlsx") => void | Promise<void>; notice?: string; exportNotice?: string;
  pending?: boolean; reading?: boolean; blocked?: boolean;
}) {
  const { range } = period;
  const results = useRef<HTMLElement>(null);
  const filters = useFilters();
  const loaded = data.state === "loaded" ? data.report : undefined;
  const csv = useCsvExport(data, canExportReport(data, range, reading || pending, blocked) ? onExport : undefined);
  const target = browseTarget(loaded, browsing);
  const primary = { data, reading, blocked, owner: browsing?.owner };
  const drilling = !!browsing?.selection;
  return <section aria-label="Analytics report" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section text-ui-primary">
    {target ? <ActivityBreadcrumbs report={target.report} selection={target.selection} onSelection={target.onSelection} browse={browsing?.browse} /> :
      <PageHeading title="Analytics" actions={<ExportReport csv={csv} range={exportRange(range, loaded)} />} />}
    <ReportNotices exportFailure={csv.error ?? (loaded ? exportNotice : undefined)} />
    <div className="analytics-sections grid min-w-0 gap-9">
      {dateNotice(period, drilling)}
      <SectionResults filters={filters} results={results} name="Runs" period={{ ...period, onRetry }} result={primary} browsing={browsing} pending={pending} notice={notice} />
      {!drilling && <SecondarySections filters={filters} period={{ ...period, onRetry }} primary={primary} results={results} browsing={browsing} />}
    </div>
  </section>;
}
