import { useId, useMemo, useState, type ContextType, type ReactNode, type RefObject } from "react";
import { Virtuoso } from "react-virtuoso";
import { ArrowDownToLine } from "lucide-react";
import { Button, EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { keepUnchangedEntries, logPlainText, visualLogSteps, type KeptEntries, type LogStep } from "./log-feed-model.js";
import type { DecisionAnswerHandler } from "./log-decision.js";
import { ServedDraftsContext } from "./log-decision-model.js";
import { LogEntryView } from "./log-feed-entry.js";
import { useLogScroll } from "./log-feed-scroll.js";
import { useLogSearch, type SearchLogNotes } from "./log-feed-search.js";
import { StepFrame } from "../../shared/steps/step-frame.js";

const LOG_WINDOW_FROM = 200;

export type LogDecisionHandler = (id: string, option: Parameters<DecisionAnswerHandler>[0], answer: Parameters<DecisionAnswerHandler>[1]) => void;

export type LogTools = Readonly<{
  query: string;
  setQuery: (query: string) => void;
  position: number;
  total: number;
  searchFailed?: boolean;
  searchBlocked?: boolean;
  step: (delta: 1 | -1) => void;
  copyState: "idle" | "copied" | "failed";
  canCopy: boolean;
  copy: () => void;
  download: (name: string) => void;
}>;

async function copyLog(steps: readonly LogStep[]): Promise<LogTools["copyState"]> {
  try {
    await navigator.clipboard.writeText(logPlainText(steps));
    return "copied";
  } catch {
    return "failed";
  }
}

function downloadLog(steps: readonly LogStep[], name: string): void {
  const url = URL.createObjectURL(new Blob([logPlainText(steps)], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url; link.download = `${name}.txt`; link.click();
  URL.revokeObjectURL(url);
}

type FeedContext = readonly [
  id: string,
  count: number,
  windowed: boolean,
  scroll: ReturnType<typeof useLogScroll>,
  search: ReturnType<typeof useLogSearch>,
  timeNote: ((id: string) => ReactNode) | undefined,
  afterStep: ((id: string) => ReactNode) | undefined,
  onDecision: LogDecisionHandler | undefined,
  onCancelRun: ((entryId: string) => void) | undefined,
];

function track<T>(targets: RefObject<Map<string, T>>, key: string, node: T | null): void {
  if (node) targets.current.set(key, node);
  else targets.current.delete(key);
}

function stepEntry(step: LogStep, entry: LogStep["entries"][number], first: boolean, [, , , scroll, , , , onDecision, onCancelRun]: FeedContext) {
  const answered = entry.kind === "decision" && entry.decision.answered;
  const handlers = entry.kind === "decision" ? { onDecision, onCancelRun } : undefined;
  const focusable = entry.kind === "decision" && !answered || step.header === false && first;
  return <div key={entry.id}
    ref={node => track(scroll.entryTargets, JSON.stringify([step.id, entry.id]), node)}
    tabIndex={focusable ? -1 : undefined}
    className={cn("rounded-lg", answered ? "outline-none" : "focus:outline-2 focus:outline-offset-2 focus:outline-ui-info")}>
    <LogEntryView entry={entry} {...handlers} timeInStep={first && (entry.kind !== "note" || step.header === false)} />
  </div>;
}

function feedStep(index: number, step: LogStep, ctx: FeedContext) {
  const [id, count, windowed, scroll, search, timeNote, afterStep] = ctx;
  const dimmed = search.dimming && !search.stepIds.has(step.id);
  return <StepFrame key={step.id} leading={<>{step.time}{timeNote?.(step.id)}</>} title={step.title} system={step.system}
    titleId={`${id}-${step.id}`} headerHidden={step.header === false} titleRef={node => track(scroll.headings, step.id, node)}
    className={cn(index < count - 1 && "border-b", windowed && index > 0 && "first:pt-5", dimmed && "opacity-45")}
    after={afterStep?.(step.id)}>
    {step.entries.map((entry, entryIndex) => stepEntry(step, entry, entryIndex === 0, ctx))}
  </StepFrame>;
}

function feedItemContent(index: number, step: LogStep, ctx: FeedContext) {
  return <div className="flow-root">{feedStep(index, step, ctx)}</div>;
}

type FeedArea = Readonly<{ trailingContent?: ReactNode; covered?: boolean }>;

function feedRootClass({ covered }: Pick<FeedArea, "covered">): string {
  return cn("min-h-0 min-w-0 flex-1 bg-ui-panel font-ui text-body text-ui-primary",
    covered ? "grid grid-cols-1 grid-rows-[auto_auto_auto_minmax(0,1fr)]" : "flex flex-col");
}

function FeedLayer({ covered, children }: Pick<FeedArea, "covered"> & Readonly<{ children: ReactNode }>) {
  return <div className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col", covered && "invisible col-start-1 row-start-4")}>{children}</div>;
}

function FeedEnd({ empty, trailingContent }: Pick<FeedArea, "trailingContent"> & Readonly<{ empty: boolean }>) {
  return <>{empty && <EmptyState className="min-h-64" title="No actions yet" />}{trailingContent}</>;
}

export function LogFeed({ onCancelRun, steps, afterStep, timeNote, area, navigation, onDecision, initialStepId, openingReady = true, searchNotes }: {
  steps: readonly LogStep[];
  onDecision?: LogDecisionHandler;
  onCancelRun?: (entryId: string) => void;
  searchNotes?: SearchLogNotes;
  initialStepId?: string;
  openingReady?: boolean;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  area?: FeedArea;
  navigation?: (jump: (stepId: string, entryId?: string) => void, tools: LogTools) => ReactNode;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [copyState, setCopyState] = useState<LogTools["copyState"]>("idle");
  const [drafts] = useState<NonNullable<ContextType<typeof ServedDraftsContext>>>(() => new Map());
  const [kept] = useState<KeptEntries>(() => new Map());
  const visual = useMemo(() => keepUnchangedEntries(visualLogSteps(steps), kept), [steps, kept]);
  const needle = query.trim();
  const windowed = visual.length > LOG_WINDOW_FROM && !needle;
  const openingStepId = openingReady ? initialStepId ?? visual.findLast(step =>
    step.entries.some(entry => entry.kind === "decision" && !entry.decision.answered && entry.decision.served?.options.length))?.id ?? visual.findLast(step =>
    step.entries.some(entry => entry.kind === "decision" && !entry.decision.answered && entry.decision.state === "failed" && entry.decision.screenshots?.length))?.id : null;
  const scroll = useLogScroll(visual, windowed, openingStepId);
  const search = useLogSearch(needle, steps, searchNotes, scroll);
  const tools: LogTools = {
    query, position: search.position, total: search.total, searchFailed: search.searchFailed, step: search.step, copyState, canCopy: visual.length > 0,
    setQuery: next => {
      setQuery(next);
      if (next.trim() === needle) return;
      scroll.skipOpening();
      search.reset();
      setCopyState("idle");
    },
    copy: () => void copyLog(visual).then(setCopyState),
    download: name => downloadLog(visual, name),
  };
  const ctx: FeedContext = [id, visual.length, windowed, scroll, search, timeNote, afterStep, onDecision, onCancelRun];
  return <ServedDraftsContext.Provider value={drafts}><div className={feedRootClass({ ...area })}>
    {navigation?.(scroll.jump, tools)}
    <FeedLayer {...area}>
    {!scroll.atEnd && visual.length > 0 && <div className="order-last flex flex-none justify-center border-t border-ui-stroke px-4 py-1.5">
      <Button size="sm" variant="ghost" icon={<ArrowDownToLine aria-hidden className="size-4" />} onClick={scroll.goLatest}>Jump to latest</Button>
    </div>}
    <div className={cn("@container min-w-0 flex-1 px-4 pb-16 pt-5", "overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info")} onScroll={scroll.onScroll} ref={scroll.attachScroller} role="region" aria-label="Run logs" tabIndex={0}>
      {windowed
        ? scroll.viewport !== null && <Virtuoso ref={scroll.list} customScrollParent={scroll.viewport} totalListHeightChanged={scroll.listHeightChanged}
          initialScrollTop={scroll.scroller.current?.scrollTop} data={visual} context={ctx} computeItemKey={(_, step) => step.id} increaseViewportBy={600}
          itemContent={feedItemContent} />
        : visual.map((step, index) => feedStep(index, step, ctx))}
      <FeedEnd {...area} empty={visual.length === 0} />
      <div />
    </div>
    </FeedLayer>
  </div></ServedDraftsContext.Provider>;
}
