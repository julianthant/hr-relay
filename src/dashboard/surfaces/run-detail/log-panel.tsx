import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefCallback } from "react";
import { Search } from "lucide-react";
import { dsFocus } from "../../ds/theme/tokens.js";
import { DelayedSpinner, IconButton, Tooltip } from "../../ds/ui.js";
import { DASHBOARD_LOGS_REGION_ID } from "../settings/settings-model.js";
import { LogFeed, type LogTools } from "./logs/log-feed.js";
import { CaptureReadsSuspendedContext, useCaptureReadsSuspended } from "./logs/log-capture-viewer-model.js";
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
import type { LogTimelineStage } from "./logs/log-timeline-model.js";
import { LogTimeline } from "./logs/log-timeline.js";
import { RunData } from "./data/run-data.js";
import { NO_SUMMARY, useRunDataMemory, type RunSummary } from "./data/run-data-model.js";
import { useRunView, type RunView, type RunViewControls } from "./run-view-model.js";
import { RunViewSwitch } from "./run-view-switch.js";

type LogHeaderProps = Readonly<{
  title: string; status?: ReactNode; subtitle?: ReactNode; notices?: ReactNode;
  refreshing: boolean; layoutKey: readonly unknown[]; search: ReactNode; children: ReactNode; followSteps?: RefCallback<HTMLElement>;
}>;

function LogHeader({ title, status, subtitle, notices, refreshing, layoutKey, search, children, followSteps }: LogHeaderProps) {
  const row = useRef<HTMLDivElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [width, setWidth] = useState(Infinity);
  const [crowded, setCrowded] = useState(false);
  const [seen, setSeen] = useState({ key: layoutKey, width });
  if (width > seen.width || layoutKey.length !== seen.key.length || layoutKey.some((value, index) => !Object.is(value, seen.key[index]))) {
    setSeen({ key: layoutKey, width });
    setCrowded(false);
  } else if (width < seen.width) setSeen({ key: layoutKey, width });
  useLayoutEffect(() => {
    const node = row.current;
    const title = heading.current;
    if (node === null || title === null) return;
    if (!crowded && (node.scrollWidth > node.clientWidth || title.scrollWidth > title.clientWidth)) setCrowded(true);
  }, [crowded, seen]);
  const attachRow = useCallback((node: HTMLDivElement | null) => {
    row.current = node;
    if (node === null) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={followSteps} className="relative min-w-0 shrink-0">
    <header className="@container border-b border-ui-stroke bg-ui-table px-4 py-[7px] min-h-11">
      <div ref={attachRow} className={cn("flex min-h-6 min-w-0 items-center gap-3", crowded && "log-header-crowded")}>
        <Tooltip content={title} whenCut variant="wrap">
          <h2 ref={heading} className="m-0 min-w-16 truncate text-heading before:block before:w-24 before:max-w-full">{title}</h2>
        </Tooltip>
        {status && <span className="log-status flex shrink-0 items-center gap-2">{status}</span>}
        <LogHeaderCompact.Provider value={crowded}>
          <span className={cn("relative ml-auto flex shrink-[9999] items-center [&>:not(.log-group-back)]:shrink-0", crowded ? "gap-0.5" : "gap-2")}>
            {refreshing && <span className="absolute inset-y-0 -left-2 flex items-center [&>span]:flex [&_svg]:size-3"><DelayedSpinner /></span>}
            {children}
          </span></LogHeaderCompact.Provider>
      </div>
      {subtitle}
      {notices}
    </header>
    {search}
  </div>;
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
  failedLaunch?: boolean;
  cover?: ReactNode;
  searchNotes?: SearchLogNotes;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  trailingContent?: ReactNode;
  summary?: RunSummary;
}>;

const NO_HEADER: LogPanelHeader = {};
const NO_BODY: LogPanelBody = {};

type PanelHeadProps = Readonly<{
  title: string;
  header: LogPanelHeader;
  onSearch?: () => void;
  tools?: LogTools;
  views?: RunViewControls;
  followSteps?: RefCallback<HTMLElement>;
}>;

const COPY_STATUS = { idle: "", copied: "Copied", failed: "Copy unavailable" } as const;

function PanelHead({ title, header, onSearch, tools, views, followSteps }: PanelHeadProps) {
  const { status, subtitle, notices, refreshing = false, toolbar, linkedRuns, onOpenLinkedRun, rerun, records, exportsBlocked } = header;
  const [searching, setSearching] = useState(false);
  const searchIcon = useRef<HTMLButtonElement>(null);
  const openSearch = () => {
    onSearch?.();
    setSearching(true);
  };
  const closeSearch = () => {
    tools?.setQuery("");
    setSearching(false);
    searchIcon.current?.focus();
  };
  return <LogHeader followSteps={followSteps} title={title} status={status} subtitle={subtitle} notices={notices} refreshing={refreshing}
    layoutKey={[title, status, subtitle, toolbar, linkedRuns, !!tools]} search={searching && tools && <LogSearch tools={tools} onClose={closeSearch} />}>
    {toolbar}{linkedRuns && <LinkedRunsButton entries={linkedRuns} onOpen={onOpenLinkedRun} />}
    {tools && <>
      <span role="status" className="text-caption text-ui-muted">{COPY_STATUS[tools.copyState]}</span>
      <IconButton ref={searchIcon} size="md" label="Search logs" aria-expanded={searching} disabled={tools.searchBlocked}
        icon={<Search aria-hidden className="size-4" />} onClick={searching ? closeSearch : openSearch} />
      {views && <RunViewSwitch {...views} />}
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
    const onView = (next: RunView) => next === "logs" && waitingStepId !== undefined ? open(waitingStepId) : show(next);
    return <>
      <PanelHead {...head} onSearch={showLogs} views={{ view, covered, onView }} tools={covered ? { ...tools, canCopy: false, total: 0, searchBlocked: true } : toolsShowingLogs(tools, showLogs)} />
      <LogTimeline stages={timeline} covered={covered} onJump={open} />
      {notices}
      {covered && <div data-log-cover className="col-start-1 row-start-3 row-end-5">{cover}</div>}
    </>;
  };
}

export const LogPanel = memo(function LogPanel({ title, steps, timeline, onDecision, onCancelRun, header = NO_HEADER, body = NO_BODY, regionRef }: {
  title: string;
  steps: readonly LogStep[];
  timeline: readonly LogTimelineStage[];
  onDecision?: LogDecisionHandler;
  onCancelRun?: (entryId: string) => void;
  header?: LogPanelHeader;
  body?: LogPanelBody;
  regionRef?: Ref<HTMLElement>;
}) {
  const { notices, content, initialStepId, openingReady, cover, searchNotes, afterStep, timeNote, trailingContent, summary = NO_SUMMARY } = body;
  const previewOnly = trailingContent !== undefined && steps.length === 0 && summary.facts.length === 0;
  const run = useRunView(steps, initialStepId, body.failedLaunch === true || previewOnly);
  const covered = cover !== undefined;
  const { memory, followSteps } = useRunDataMemory(steps);
  const capturesSuspended = useCaptureReadsSuspended();
  const head: PanelHeadProps = { title, header };
  return <section ref={regionRef} id={DASHBOARD_LOGS_REGION_ID} tabIndex={-1} aria-label="Selected run logs" className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel font-ui text-ui-primary [--ds-control-bg:var(--ui-fill)] [--ds-control-fg:var(--ui-primary)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]", regionRef && dsFocus)}>
    {content ? <><PanelHead {...head} />{notices}{content}</> : <CaptureReadsSuspendedContext.Provider value={capturesSuspended}>
      <LogFeed steps={steps} afterStep={afterStep} timeNote={timeNote}
        area={{ trailingContent, covered, arrival: run.arrival,
          data: run.view === "data" ? <RunData covered={covered} steps={steps} summary={summary} memory={memory} /> : undefined }}
        initialStepId={initialStepId} openingReady={openingReady} onDecision={onDecision} onCancelRun={onCancelRun}
        searchNotes={searchNotes} navigation={feedNavigation({ ...head, followSteps }, timeline, { notices, cover }, run)} />
    </CaptureReadsSuspendedContext.Provider>}
  </section>;
});
