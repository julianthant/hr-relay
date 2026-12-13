import { useId, useMemo, useState, type ContextType, type ReactNode } from "react";
import { Virtuoso } from "react-virtuoso";
import { ArrowDownToLine } from "lucide-react";
import { Button, EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/utils.js";
import { logPlainText, visualLogSteps, type LogStep } from "./log-feed-model.js";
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
  step: (delta: 1 | -1) => void;
  copyState: "idle" | "copied" | "failed";
  canCopy: boolean;
  copy: () => void;
  download: (name: string) => void;
}>;

async function copyLog(steps: readonly LogStep[]): Promise<LogTools["copyState"]> {
  try { await navigator.clipboard.writeText(logPlainText(steps)); return "copied"; }
  catch { return "failed"; }
}

function downloadLog(steps: readonly LogStep[], name: string): void {
  const url = URL.createObjectURL(new Blob([logPlainText(steps)], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url; link.download = `${name}.txt`; link.click();
  URL.revokeObjectURL(url);
}

export function LogFeed({ onCancelRun, steps, afterStep, timeNote, trailingContent, navigation, onDecision, initialStepId, searchNotes }: {
  steps: readonly LogStep[];
  onDecision?: LogDecisionHandler;
  onCancelRun?: (entryId: string) => void;
  searchNotes?: SearchLogNotes;
  initialStepId?: string;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  trailingContent?: ReactNode;
  navigation?: (jump: (stepId: string, entryId?: string) => void, tools: LogTools) => ReactNode;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [copyState, setCopyState] = useState<LogTools["copyState"]>("idle");
  const [drafts] = useState<NonNullable<ContextType<typeof ServedDraftsContext>>>(() => new Map());
  const visual = useMemo(() => visualLogSteps(steps), [steps]);
  const needle = query.trim();
  const windowed = visual.length > LOG_WINDOW_FROM && !needle;
  const scroll = useLogScroll(visual, windowed, initialStepId);
  const search = useLogSearch(needle, steps, searchNotes, scroll);
  const tools: LogTools = {
    query, position: search.position, total: search.total, searchFailed: search.searchFailed, step: search.step, copyState, canCopy: visual.length > 0,
    setQuery: next => {
      setQuery(next);
      if (next.trim() !== needle) { search.reset(); setCopyState("idle"); }
    },
    copy: () => void copyLog(visual).then(setCopyState),
    download: name => downloadLog(visual, name),
  };
  const stepNode = (step: LogStep, index: number) => <StepFrame key={step.id} leading={step.header === false && step.entries[0]?.kind === "note" ? undefined : <>{step.time}{timeNote?.(step.id)}</>} title={step.title} system={step.system} titleId={`${id}-${step.id}`} headerHidden={step.header === false}
    titleRef={node => { if (node) scroll.headings.current.set(step.id, node); else scroll.headings.current.delete(step.id); }}
    className={cn(index < visual.length - 1 && "border-b", windowed && index > 0 && "first:pt-5", search.dimming && !search.stepIds.has(step.id) && "opacity-45")}
    after={afterStep?.(step.id)}>
    {step.entries.map((entry, entryIndex) => <div key={entry.id}
      ref={node => { const key = JSON.stringify([step.id, entry.id]); if (node) scroll.entryTargets.current.set(key, node); else scroll.entryTargets.current.delete(key); }}
      tabIndex={(entry.kind === "decision" && !entry.decision.answered) || (step.header === false && entryIndex === 0) ? -1 : undefined}
      className={cn("rounded-lg", entry.kind === "decision" && entry.decision.answered ? "outline-none" : "focus:outline-2 focus:outline-offset-2 focus:outline-ui-info")}><LogEntryView entry={entry} onDecision={onDecision} onCancelRun={onCancelRun} timeInStep={entryIndex === 0} /></div>)}
  </StepFrame>;
  const initialIndex = initialStepId === undefined ? -1 : visual.findIndex(step => step.id === initialStepId);
  return <ServedDraftsContext.Provider value={drafts}><div className={cn("ui-theme-scope flex min-h-0 min-w-0 flex-1 flex-col bg-ui-panel font-ui text-body text-ui-primary")}>
    {navigation?.(scroll.jump, tools)}
    <div className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col")}>
    {!scroll.atEnd && visual.length > 0 && <div className="order-last flex flex-none justify-end border-t border-ui-stroke px-4 py-1.5"><Button size="sm" variant="ghost" icon={<ArrowDownToLine aria-hidden className="size-4" />} onClick={scroll.goLatest}>Jump to latest</Button></div>}
    <div className={cn("@container min-w-0 flex-1 px-4 pb-6 pt-5", "overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info")} onScroll={scroll.measureEnd} ref={scroll.attachScroller} role="region" aria-label="Run logs" tabIndex={0}>
      {windowed
        ? scroll.viewport !== null && <Virtuoso ref={scroll.list} customScrollParent={scroll.viewport} totalListHeightChanged={scroll.measureEnd} data={visual} computeItemKey={(_, step) => step.id} increaseViewportBy={600}
          {...(initialIndex < 0 ? {} : { initialTopMostItemIndex: initialIndex })} itemContent={(index, step) => <div className="flow-root">{stepNode(step, index)}</div>} />
        : visual.map(stepNode)}
      {!visual.length && <EmptyState className="min-h-64" title="No actions yet" />}
      {trailingContent}
      <div />
    </div>
    </div>
  </div></ServedDraftsContext.Provider>;
}
