import { type ReactNode, type RefObject } from "react";
import type { ActivityDrilldownData, ActivityBrowse, ActivitySelectionHandler } from './activity-drilldown-model.js';
import { useViewState } from "../../app/navigation/view-route-model.js";
import type { Section } from "./activity-route-model.js";
import type { ActivityReportWiring } from "./activity.js";
import type { ActivityDateRange } from "./activity-model.js";
import { useActivityPopulationFocus, type ActivitySummary, type ActivityViewState } from "./activity-view-model.js";

export type ActivityPeriod = Readonly<{ range: ActivityDateRange & { refusal?: string }; today: string; hold?: ReactNode; onRange: (range: ActivityDateRange) => void }>;
export type ActivityBrowsing = Readonly<{ selection: ActivityBrowse | null; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null; owner?: object }>;
export type SectionPeriod = ActivityPeriod & { onRetry?: () => void; onSelection?: ActivitySelectionHandler; result?: ActivityReportWiring["assistant"] };
export type Periods = ActivityPeriod & { onRetry?: () => void; workflows?: SectionPeriod; assistant?: SectionPeriod };
export type Population = { data: ActivityViewState; reading: boolean; blocked: boolean; owner?: object };
export type SectionProps = {
  filters: ReturnType<typeof useFilters>;
  results?: RefObject<HTMLElement | null>; name: Section; period: SectionPeriod; result: NonNullable<SectionPeriod["result"]> | Population;
  browsing?: ActivityBrowsing; pending?: boolean; notice?: string; shared?: { name: string; region: RefObject<HTMLElement | null>; retry: boolean };
};

export function browseTarget(loaded: ActivitySummary | undefined, browsing: ActivityBrowsing | undefined) {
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

export function useSection(props: SectionProps) {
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
  return { ...facts, focus, toolbarFocus, waiting, failed, workflows: loaded?.analytics.workflows ?? [] };
}

export function useFilters() {
  const [filters, setFilters] = useViewState("activityFilters", {});
  return { filters, setFilters };
}

export function sectionWorkflow({ name, filters: { filters, setFilters } }: SectionProps, loaded: ActivitySummary | undefined) {
  const key = name === "Runs" ? "runs" : "workflows";
  const chosen = filters[key] ?? "all";
  const workflow = chosen === "all" || loaded?.analytics.workflows.some(row => row.id === chosen) ? chosen : "all";
  return { workflow, setWorkflow: (value: string) => setFilters({ ...filters, [key]: value }) };
}
