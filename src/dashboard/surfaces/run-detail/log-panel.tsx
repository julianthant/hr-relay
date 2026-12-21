import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { dsFocus } from "../../ds/theme/tokens.js";
import { DASHBOARD_LOGS_REGION_ID } from "../settings/settings-model.js";
import { LogFeed, type LogDecisionHandler, type LogTools } from "./logs/log-feed.js";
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

function LogHeader({ title, status, subtitle, searching, layoutKey, children }: { title: string; status?: ReactNode; subtitle?: ReactNode; searching: boolean; layoutKey: readonly unknown[]; children: ReactNode }) {
  const row = useRef<HTMLDivElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [width, setWidth] = useState(Infinity);
  const [level, setLevel] = useState(0);
  const key = [searching, ...layoutKey];
  const [seen, setSeen] = useState({ key, width });
  if (width > seen.width || key.length !== seen.key.length || key.some((value, index) => !Object.is(value, seen.key[index]))) { setSeen({ key, width }); setLevel(0); }
  else if (width < seen.width) setSeen({ key, width });
  useLayoutEffect(() => {
    const node = row.current;
    const title = heading.current;
    if (node === null || title === null) return;
    if (level < (searching ? 2 : 1) && (node.scrollWidth > node.clientWidth || title.scrollWidth > title.clientWidth)) setLevel(level + 1);
  }, [level, seen, searching]);
  const attachRow = useCallback((node: HTMLDivElement | null) => {
    row.current = node;
    if (node === null) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const stacked = searching && level === 2;
  return <header className="shrink-0 border-b border-ui-stroke bg-ui-table px-4 py-[7px] min-h-11">
    <div ref={attachRow} className={cn("flex min-h-6 min-w-0 items-center gap-3", stacked && "flex-wrap")}><h2 ref={heading} className={cn("m-0 truncate text-heading", searching ? "min-w-24" : "min-w-0")} title={title}>{title}</h2>{status && <span className="flex shrink-0 items-center gap-2">{status}</span>}
      <LogHeaderCompact.Provider value={level > 0}><span className={cn("ml-auto flex items-center gap-2", searching ? "min-w-0 [&>:not([role=search])]:shrink-0" : "shrink-0", stacked && "w-full flex-wrap justify-end [&>[role=search]]:w-auto [&>[role=search]]:min-w-[300px] [&>[role=search]]:flex-1")}>{children}</span></LogHeaderCompact.Provider>
    </div>
    {subtitle}
  </header>;
}

export type LogPanelHeader = Readonly<{
  status?: ReactNode;
  subtitle?: ReactNode;
  toolbar?: ReactNode;
  linkedRuns?: readonly LinkedRunEntry[];
  onOpenLinkedRun?: (target: LinkedRunWire) => void;
  runActions?: ReactNode;
  rerun?: LogMenuRerun;
  records?: LogMenuRecords;
  exportsBlocked?: boolean;
}>;

export type LogPanelBody = Readonly<{
  navigation?: ReactNode;
  content?: ReactNode;
  initialStepId?: string;
  openingReady?: boolean;
  searchNotes?: SearchLogNotes;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  trailingContent?: ReactNode;
}>;

const NO_HEADER: LogPanelHeader = {};
const NO_BODY: LogPanelBody = {};

type PanelHeadProps = Readonly<{
  title: string;
  header: LogPanelHeader;
  searching: boolean;
  onSearching: (searching: boolean) => void;
  tools?: LogTools;
}>;

const COPY_STATUS = { idle: "", copied: "Copied", failed: "Copy unavailable" } as const;

function PanelHead({ title, header, searching, onSearching, tools }: PanelHeadProps) {
  const { status, subtitle, toolbar, linkedRuns, onOpenLinkedRun, rerun, records, exportsBlocked } = header;
  return <LogHeader title={title} status={status} subtitle={subtitle} searching={searching} layoutKey={[title, status, subtitle, toolbar, linkedRuns, !!tools]}>
    {toolbar}{linkedRuns && <LinkedRunsButton entries={linkedRuns} onOpen={onOpenLinkedRun} />}
    {tools && <>
      <span role="status" className="text-caption text-ui-muted">{COPY_STATUS[tools.copyState]}</span>
      <LogSearch tools={tools} onOpenChange={onSearching} />
    </>}
    <LogActionsMenu title={title} tools={tools && exportsBlocked ? { ...tools, canCopy: false } : tools} rerun={rerun} records={records} />
  </LogHeader>;
}

function feedNavigation(head: PanelHeadProps, timeline: readonly LogTimelineStage[], below: ReactNode) {
  return (jump: (stepId: string) => void, tools: LogTools): ReactNode => <>
    <PanelHead {...head} tools={tools} />
    <LogTimeline stages={timeline} onJump={stepId => jump(stepId)} />
    {below}
  </>;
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
  const [searching, setSearching] = useState(false);
  const { navigation, content, initialStepId, openingReady, searchNotes, afterStep, timeNote, trailingContent } = body;
  const { runActions } = header;
  const head: PanelHeadProps = { title, header, searching, onSearching: setSearching };
  const below = <>
    {navigation}
    {runActions && <div role="group" aria-label="Run actions" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-ui-stroke px-4 py-2 empty:hidden">{runActions}</div>}
  </>;
  return <section ref={regionRef} id={DASHBOARD_LOGS_REGION_ID} tabIndex={-1} aria-label="Selected run logs" className={cn("ui-theme-scope flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel font-ui text-ui-primary [--ds-control-bg:var(--ui-table)] [--ds-control-fg:var(--ui-primary)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]", regionRef && dsFocus)}>
    {content ? <><PanelHead {...head} />{below}{content}</> : <LogFeed steps={steps} afterStep={afterStep} timeNote={timeNote}
      trailingContent={trailingContent} initialStepId={initialStepId} openingReady={openingReady} onDecision={onDecision} onCancelRun={onCancelRun}
      searchNotes={searchNotes} navigation={feedNavigation(head, timeline, below)} />}
  </section>;
});
