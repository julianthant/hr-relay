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

function overflowsWithoutMarks(row: HTMLElement, title: HTMLElement): boolean {
  row.dataset.measuring = "";
  const overflows = row.scrollWidth > row.clientWidth || title.scrollWidth > title.clientWidth;
  delete row.dataset.measuring;
  return overflows;
}

type LogHeaderProps = Readonly<{
  title: string; status?: ReactNode; subtitle?: ReactNode; marks?: ReactNode; note?: ReactNode;
  searching: boolean; layoutKey: readonly unknown[]; children: ReactNode;
}>;

function LogHeader({ title, status, subtitle, marks, note, searching, layoutKey, children }: LogHeaderProps) {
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
    if (level < (searching ? 2 : 1) && overflowsWithoutMarks(node, title)) setLevel(level + 1);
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
    <div ref={attachRow} className={cn("group/head flex min-h-6 min-w-0 items-center gap-3", stacked && "flex-wrap")}><h2 ref={heading} className="m-0 min-w-24 shrink-[999] truncate text-heading" title={title}>{title}</h2>{status && <span className="flex shrink-0 items-center gap-2">{status}</span>}
      <LogHeaderCompact.Provider value={level > 0}>
        <span className={cn("ml-auto flex min-w-0 items-center [&>:not([role=search],[data-log-marks])]:shrink-0", level > 0 ? "gap-0.5" : "gap-2", stacked && "w-full flex-wrap justify-end [&>[role=search]]:w-auto [&>[role=search]]:min-w-[300px] [&>[role=search]]:flex-1")}>
          {marks && <span data-log-marks className="flex min-w-0 items-center justify-end gap-2 overflow-clip [overflow-clip-margin:3px] group-data-[measuring]/head:hidden">{marks}</span>}
          {children}
        </span></LogHeaderCompact.Provider>
    </div>
    {subtitle}
    {note}
  </header>;
}

export type LogPanelHeader = Readonly<{
  status?: ReactNode;
  subtitle?: ReactNode;
  marks?: ReactNode;
  note?: ReactNode;
  toolbar?: ReactNode;
  linkedRuns?: readonly LinkedRunEntry[];
  onOpenLinkedRun?: (target: LinkedRunWire) => void;
  rerun?: LogMenuRerun;
  records?: LogMenuRecords;
  exportsBlocked?: boolean;
}>;

export type LogPanelBody = Readonly<{
  content?: ReactNode;
  initialStepId?: string;
  openingReady?: boolean;
  searchNotes?: SearchLogNotes;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  leadingContent?: ReactNode;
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
  const { status, subtitle, marks, note, toolbar, linkedRuns, onOpenLinkedRun, rerun, records, exportsBlocked } = header;
  return <LogHeader title={title} status={status} subtitle={subtitle} marks={marks} note={note} searching={searching} layoutKey={[title, status, subtitle, toolbar, linkedRuns, !!tools]}>
    {toolbar}{linkedRuns && <LinkedRunsButton entries={linkedRuns} onOpen={onOpenLinkedRun} />}
    {tools && <>
      <span role="status" className="text-caption text-ui-muted">{COPY_STATUS[tools.copyState]}</span>
      <LogSearch tools={tools} onOpenChange={onSearching} />
    </>}
    <LogActionsMenu title={title} tools={tools && exportsBlocked ? { ...tools, canCopy: false } : tools} rerun={rerun} records={records} />
  </LogHeader>;
}

function feedNavigation(head: PanelHeadProps, timeline: readonly LogTimelineStage[]) {
  return (jump: (stepId: string) => void, tools: LogTools): ReactNode => <>
    <PanelHead {...head} tools={tools} />
    <LogTimeline stages={timeline} onJump={stepId => jump(stepId)} />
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
  const { content, initialStepId, openingReady, searchNotes, afterStep, timeNote, leadingContent, trailingContent } = body;
  const head: PanelHeadProps = { title, header, searching, onSearching: setSearching };
  return <section ref={regionRef} id={DASHBOARD_LOGS_REGION_ID} tabIndex={-1} aria-label="Selected run logs" className={cn("ui-theme-scope flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel font-ui text-ui-primary [--ds-control-bg:var(--ui-table)] [--ds-control-fg:var(--ui-primary)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]", regionRef && dsFocus)}>
    {content ? <><PanelHead {...head} />{content}</> : <LogFeed steps={steps} afterStep={afterStep} timeNote={timeNote}
      edges={{ first: leadingContent, last: trailingContent }} initialStepId={initialStepId} openingReady={openingReady} onDecision={onDecision} onCancelRun={onCancelRun}
      searchNotes={searchNotes} navigation={feedNavigation(head, timeline)} />}
  </section>;
});
