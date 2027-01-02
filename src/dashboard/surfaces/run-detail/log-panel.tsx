import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefCallback } from "react";
import { Search } from "lucide-react";
import { DelayedSpinner, IconButton, Tooltip } from "../../ds/ui.js";
import { RunPanelRegion } from "../shared/loading/loading.js";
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
import { LiveLogContext, type LogTimelineStage } from "./logs/log-timeline-model.js";
import { LogTimeline } from "./logs/log-timeline.js";
import { RunData } from "./data/run-data.js";
import { NO_SUMMARY, useRunDataMemory, type RunSummary } from "./data/run-data-model.js";
import { useRunView, type useRunViewState, type RunView, type RunViewControls } from "./run-view-model.js";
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
  live?: boolean;
  notices?: ReactNode;
  content?: ReactNode;
  initialStepId?: string;
  openingReady?: boolean;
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

function feedNavigation(head: PanelHeadProps, timeline: readonly LogTimelineStage[], { notices, cover, content }: Pick<LogPanelBody, "notices" | "cover" | "content">, run: ReturnType<typeof useRunView>) {
  const covered = cover !== undefined;
  const placeholder = Boolean(content);
  const { view, show, waitingStepId } = run;
  const showLogs = () => show("logs");
  return (jump: (stepId: string) => void, tools: LogTools): ReactNode => {
    const open = (stepId: string) => {
      showLogs();
      jump(stepId);
    };
    const onView = (next: RunView) => next === "logs" && waitingStepId !== undefined ? open(waitingStepId) : show(next);
    return <>
      {placeholder ? <PanelHead {...head} /> : <PanelHead {...head} onSearch={showLogs} views={{ view, covered, onView }}
        tools={covered ? { ...tools, canCopy: false, total: 0, searchBlocked: true } : toolsShowingLogs(tools, showLogs)} />}
      {!placeholder && <LogTimeline stages={timeline} covered={covered} onJump={open} />}
      {notices}
      {covered && <div data-log-cover className="col-start-1 row-start-3 row-end-5">{cover}</div>}
    </>;
  };
}

export const LogPanel = memo(function LogPanel({ title, steps, timeline, onDecision, onCancelRun, header = NO_HEADER, body = NO_BODY, regionRef, viewState }: {
  title: string;
  steps: readonly LogStep[];
  timeline: readonly LogTimelineStage[];
  onDecision?: LogDecisionHandler;
  onCancelRun?: (entryId: string) => void;
  header?: LogPanelHeader;
  body?: LogPanelBody;
  regionRef?: Ref<HTMLElement>;
  viewState?: ReturnType<typeof useRunViewState>;
}) {
  const { notices, content, initialStepId, openingReady, searchNotes, afterStep, timeNote, trailingContent, summary = NO_SUMMARY } = body;
  const run = useRunView(steps, initialStepId, trailingContent !== undefined && steps.length === 0 && summary.facts.length === 0, viewState);
  const cover = content ? undefined : body.cover;
  const covered = cover !== undefined;
  const { memory, followSteps } = useRunDataMemory(steps);
  const executing = body.live === true && timeline.some(stage => stage.state === "active" || stage.state === "cancelling");
  const capturesSuspended = useCaptureReadsSuspended();
  const head: PanelHeadProps = { title, header };
  const panel = <LiveLogContext.Provider value={executing}>
    <CaptureReadsSuspendedContext.Provider value={capturesSuspended}>
      <LogFeed steps={steps} afterStep={afterStep} timeNote={timeNote}
        area={{ trailingContent, covered, arrival: run.arrival, placeholder: content,
          data: run.view === "data" ? <RunData covered={covered} steps={steps} summary={summary} memory={memory} /> : undefined }}
        initialStepId={initialStepId} openingReady={openingReady} onDecision={onDecision} onCancelRun={onCancelRun}
        searchNotes={searchNotes} navigation={feedNavigation({ ...head, followSteps }, timeline, { notices, cover, content }, run)} />
    </CaptureReadsSuspendedContext.Provider>
  </LiveLogContext.Provider>;
  return viewState === undefined ? <RunPanelRegion regionRef={regionRef}>{panel}</RunPanelRegion> : panel;
});
