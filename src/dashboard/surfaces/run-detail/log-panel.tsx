import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { dsFocus } from "../../ds/theme/tokens.js";
import { DelayedSpinner, Tooltip } from "../../ds/ui.js";
import { DASHBOARD_LOGS_REGION_ID } from "../settings/settings-model.js";
import { LogFeed, type LogTools } from "./logs/log-feed.js";
import type { LogDecisionHandler } from "./logs/log-feed-entry.js";
import type { SearchLogNotes } from "./logs/log-feed-search.js";
import type { LogStep } from "./logs/log-feed-model.js";
import { LogActionsMenu, type LogMenuRecords, type LogMenuRerun } from "./logs/log-actions-menu.js";
import { LogSearch } from "./logs/log-search.js";
import { LogHeaderCompact } from "./logs/log-header-compact.js";
import { cn } from "../../lib/class-names.js";
import { LinkedRunsButton } from "./linked-runs.js";
import type { LinkedRunEntry } from "./linked-runs-model.js";
import type { LinkedRunWire } from "../queue/queue-model.js";
import { inProgress, LiveLogContext, type LogTimelineStage } from "./logs/log-timeline-model.js";
import { LogTimeline } from "./logs/log-timeline.js";
import { RunData } from "./data/run-data.js";
import { NO_SUMMARY, type RunSummary } from "./data/run-data-model.js";
import { useRunView, type RunViewControls } from "./run-view-model.js";
import { RunViewSwitch } from "./run-view-switch.js";

type LogHeaderProps = Readonly<{
  title: string; status?: ReactNode; subtitle?: ReactNode; notices?: ReactNode;
  refreshing: boolean; searching: boolean; layoutKey: readonly unknown[]; children: ReactNode;
}>;

function LogHeader({ title, status, subtitle, notices, refreshing, searching, layoutKey, children }: LogHeaderProps) {
  const row = useRef<HTMLDivElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [width, setWidth] = useState(Infinity);
  const [crowded, setCrowded] = useState(false);
  const key = [searching, ...layoutKey];
  const [seen, setSeen] = useState({ key, width });
  if (width > seen.width || key.length !== seen.key.length || key.some((value, index) => !Object.is(value, seen.key[index]))) {
    setSeen({ key, width });
    setCrowded(false);
  } else if (width < seen.width) setSeen({ key, width });
  useLayoutEffect(() => {
    const node = row.current;
    const title = heading.current;
    if (node === null || title === null) return;
    if (!searching && !crowded && (node.scrollWidth > node.clientWidth || title.scrollWidth > title.clientWidth)) setCrowded(true);
  }, [crowded, seen, searching]);
  const attachRow = useCallback((node: HTMLDivElement | null) => {
    row.current = node;
    if (node === null) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const compact = searching || crowded;
  return <header className="@container shrink-0 border-b border-ui-stroke bg-ui-table px-4 py-[7px] min-h-11 has-[[role=search]]:py-[5px]">
    <div ref={attachRow} className={cn("flex min-h-6 min-w-0 items-center gap-3", searching && "log-search-row")}>
      <Tooltip content={title} whenCut variant="wrap">
        <h2 ref={heading} className={cn("m-0 truncate text-heading", searching ? "min-w-24 max-w-[calc(100cqi-640px)]" : "min-w-16")}>{title}</h2>
      </Tooltip>
      {status && <span className="log-status flex shrink-0 items-center gap-2 empty:hidden">{status}</span>}
      <LogHeaderCompact.Provider value={compact}>
        <span className={cn("relative ml-auto flex items-center", compact ? "gap-0.5" : "gap-2",
          searching ? "min-w-0 flex-1 [&>:not([role=search])]:shrink-0" : "shrink-[9999] [&>:not(.log-group-back)]:shrink-0")}>
          {refreshing && <span className="absolute inset-y-0 -left-2 flex items-center [&>span]:flex [&_svg]:size-3"><DelayedSpinner /></span>}
          {children}
        </span></LogHeaderCompact.Provider>
    </div>
    {subtitle}
    {notices}
  </header>;
}

export type LogPanelHeader = Readonly<{
  status?: ReactNode;
  subtitle?: ReactNode;
  notices?: ReactNode;
  refreshing?: boolean;
  toolbar?: ReactNode;
  linkedRuns?: readonly LinkedRunEntry[];
  onOpenLinkedRun?: (target: LinkedRunWire) => void;
  rerun?: LogMenuRerun;
  records?: LogMenuRecords;
  exportsBlocked?: boolean;
}>;

export type LogPanelBody = Readonly<{
  notices?: ReactNode;
  content?: ReactNode;
  initialStepId?: string;
  openingReady?: boolean;
  cover?: ReactNode;
  searchNotes?: SearchLogNotes;
  afterStep?: (id: string) => ReactNode;
  trailingContent?: ReactNode;
  summary?: RunSummary;
}>;

const NO_HEADER: LogPanelHeader = {};
const NO_BODY: LogPanelBody = {};

type PanelHeadProps = Readonly<{
  title: string;
  header: LogPanelHeader;
  searching: boolean;
  onSearching: (searching: boolean) => void;
  tools?: LogTools;
  views?: RunViewControls;
}>;

const COPY_STATUS = { idle: "", copied: "Copied", failed: "Copy unavailable" } as const;

function PanelHead({ title, header, searching, onSearching, tools, views }: PanelHeadProps) {
  const { status, subtitle, notices, refreshing = false, toolbar, linkedRuns, onOpenLinkedRun, rerun, records, exportsBlocked } = header;
  return <LogHeader title={title} status={status} subtitle={subtitle} notices={notices} refreshing={refreshing} searching={searching}
    layoutKey={[title, status, subtitle, toolbar, linkedRuns, !!tools, !!views?.onDecision]}>
    {toolbar}{linkedRuns && <LinkedRunsButton entries={linkedRuns} onOpen={onOpenLinkedRun} />}
    {tools && <>
      <span role="status" className="text-caption text-ui-muted">{COPY_STATUS[tools.copyState]}</span>
      {views && <RunViewSwitch {...views} />}
      <LogSearch tools={tools} onOpenChange={onSearching} />
    </>}
    <LogActionsMenu tools={tools && exportsBlocked ? { ...tools, canCopy: false } : tools} views={views} rerun={rerun} records={records} />
  </LogHeader>;
}

function toolsShowingLogs(tools: LogTools, showLogs: () => void): LogTools {
  return { ...tools,
    setQuery: query => {
      if (query.trim()) showLogs();
      tools.setQuery(query);
    },
    step: delta => {
      showLogs();
      tools.step(delta);
    } };
}

function feedNavigation(head: PanelHeadProps, timeline: readonly LogTimelineStage[], { notices, cover }: Pick<LogPanelBody, "notices" | "cover">, run: ReturnType<typeof useRunView>) {
  const covered = cover !== undefined;
  const { view, show, waitingStepId } = run;
  const showLogs = () => show("logs");
  return (jump: (stepId: string) => void, tools: LogTools): ReactNode => {
    const open = (stepId: string) => {
      showLogs();
      jump(stepId);
    };
    const onDecision = view === "logs" || waitingStepId === undefined ? undefined : () => open(waitingStepId);
    return <>
      <PanelHead {...head} views={{ view, covered, onView: show, onDecision }} tools={covered ? { ...tools, canCopy: false, total: 0, searchBlocked: true } : toolsShowingLogs(tools, showLogs)} />
      <LogTimeline stages={timeline} covered={covered} onJump={open} />
      {notices}
      {covered && <div data-log-cover className="col-start-1 row-start-3 row-end-5">{cover}</div>}
    </>;
  };
}

export const LogPanel = memo(function LogPanel({ title, steps, timeline, live = false, onDecision, onCancelRun, header = NO_HEADER, body = NO_BODY, regionRef }: {
  title: string;
  steps: readonly LogStep[];
  live?: boolean;
  timeline: readonly LogTimelineStage[];
  onDecision?: LogDecisionHandler;
  onCancelRun?: (entryId: string) => void;
  header?: LogPanelHeader;
  body?: LogPanelBody;
  regionRef?: Ref<HTMLElement>;
}) {
  const [searching, setSearching] = useState(false);
  const { notices, content, initialStepId, openingReady, cover, searchNotes, afterStep, trailingContent, summary = NO_SUMMARY } = body;
  const run = useRunView(steps, initialStepId, trailingContent !== undefined && steps.length === 0 && summary.facts.length === 0);
  const covered = cover !== undefined;
  const onSearching = (open: boolean) => {
    if (open && !covered) run.show("logs");
    setSearching(open);
  };
  const head: PanelHeadProps = { title, header, searching, onSearching };
  return <section ref={regionRef} id={DASHBOARD_LOGS_REGION_ID} tabIndex={-1} aria-label="Selected run logs" className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel font-ui text-ui-primary [--ds-control-bg:var(--ui-fill)] [--ds-control-fg:var(--ui-primary)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]", regionRef && dsFocus)}>
    <LiveLogContext.Provider value={live && timeline.some(stage => inProgress(stage.state))}>
      {content ? <><PanelHead {...head} />{notices}{content}</> : <LogFeed steps={steps} afterStep={afterStep}
        area={{ trailingContent, covered, arrival: run.arrival,
          data: run.view === "data" ? <RunData covered={covered} steps={steps} summary={summary} /> : undefined }}
        initialStepId={initialStepId} openingReady={openingReady} onDecision={onDecision} onCancelRun={onCancelRun}
        searchNotes={searchNotes} navigation={feedNavigation(head, timeline, { notices, cover }, run)} />}
    </LiveLogContext.Provider>
  </section>;
});
