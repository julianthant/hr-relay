import { useId, useMemo, useState, type ContextType, type ReactNode } from "react";
import { Virtuoso } from "react-virtuoso";
import { ArrowDownToLine, ClipboardList } from "lucide-react";
import { Button, EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { keepUnchanged, logPlainText, openingStep, visualLogSteps, type DecisionArrival, type FeedOpening, type KeptLog, type LogStep } from "./log-feed-model.js";
import { CaptureNamesContext, CapturePreviewsWithheldContext } from "./log-capture-viewer-model.js";
import { ServedDraftsContext } from "./log-decision-model.js";
import { BLOCK_ENTRIES, screenshotBlocks, screenshotsOf } from "./log-feed-text.js";
import { captureNames } from "./log-screenshots-model.js";
import { EVERY_BLOCK, type Near } from "./log-feed-window.js";
import { FeedStep, type LogDecisionHandler, type StepFeed } from "./log-feed-entry.js";
import { useLogScroll } from "./log-feed-scroll.js";
import { useLogSearch, type SearchLogNotes } from "./log-feed-search.js";

const LOG_WINDOW_FROM = 200;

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
  download: () => void;
}>;

async function copyLog(steps: readonly LogStep[]): Promise<LogTools["copyState"]> {
  try {
    await navigator.clipboard.writeText(logPlainText(steps));
    return "copied";
  } catch {
    return "failed";
  }
}

function downloadLog(steps: readonly LogStep[]): void {
  const url = URL.createObjectURL(new Blob([logPlainText(steps)], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "Relay logs.txt";
  link.click();
  URL.revokeObjectURL(url);
}

type FeedContext = readonly [
  feed: StepFeed,
  starts: readonly number[],
  near: Near | undefined,
  search: ReturnType<typeof useLogSearch>,
  timeNote: ((id: string) => ReactNode) | undefined,
  afterStep: ((id: string) => ReactNode) | undefined,
];

function feedStep(index: number, step: LogStep, [feed, starts, near, search, timeNote, afterStep]: FeedContext) {
  const start = starts[index], blocks = starts[index + 1] - start;
  const [from, to, ...kept] = (near ?? EVERY_BLOCK).map(block => Math.max(-1, Math.min(block - start, blocks)));
  const dimmed = search.dimming && !search.stepIds.has(step.id);
  return <FeedStep key={step.id} step={step} feed={feed} from={from} to={to} kept={kept.filter(block => block >= 0 && block < blocks).join()} note={timeNote?.(step.id)} after={afterStep?.(step.id)}
    className={cn(index < starts.length - 2 && "border-b", near === undefined && index > 0 && "first:pt-5", dimmed && "opacity-45")} />;
}

function feedItemContent(index: number, step: LogStep, ctx: FeedContext) {
  return <div className="flow-root">{feedStep(index, step, ctx)}</div>;
}

function blockStarts(steps: readonly LogStep[]): readonly number[] {
  const starts = [0];
  for (const step of steps) starts.push(starts[starts.length - 1] + Math.ceil(step.entries.length / BLOCK_ENTRIES));
  return starts;
}

type FeedMemory = Readonly<{ drafts: NonNullable<ContextType<typeof ServedDraftsContext>>; kept: KeptLog }>;
type FeedArea = Readonly<{ trailingContent?: ReactNode; covered?: boolean; data?: ReactNode; arrival?: DecisionArrival; placeholder?: ReactNode }>;

const NO_AREA: FeedArea = {};

function feedSteps(visual: readonly LogStep[], windowed: boolean, scroll: ReturnType<typeof useLogScroll>, ctx: FeedContext) {
  return windowed
    ? scroll.viewport !== null && <Virtuoso ref={scroll.list} customScrollParent={scroll.viewport} totalListHeightChanged={scroll.listHeightChanged}
      initialScrollTop={scroll.scroller.current?.scrollTop} data={visual} context={ctx} computeItemKey={(_, step) => step.id} increaseViewportBy={600}
      itemContent={feedItemContent} />
    : visual.map((step, index) => feedStep(index, step, ctx));
}

function feedEnd({ trailingContent }: FeedArea, empty: boolean) {
  return trailingContent ?? (empty && <EmptyState icon={<ClipboardList aria-hidden />} className="h-full" title="No actions yet" />);
}

function feedOpening(visual: readonly LogStep[], arrival: DecisionArrival | undefined, first: string | undefined, ready: boolean): FeedOpening {
  return { stepId: ready ? visual.find(step => step.id === arrival?.stepId)?.id ?? first : null, arrival: arrival?.count ?? 0 };
}

function feedJump({ atEnd, goLatest }: ReturnType<typeof useLogScroll>, empty: boolean) {
  return !atEnd && !empty && <div className="order-last flex flex-none justify-center border-t border-ui-stroke px-4 py-1.5">
    <Button size="sm" variant="ghost" icon={<ArrowDownToLine aria-hidden className="size-4" />} onClick={goLatest}>Jump to latest</Button>
  </div>;
}

export function LogFeed({ onCancelRun, steps, afterStep, timeNote, area = NO_AREA, navigation, onDecision, initialStepId, openingReady = true, searchNotes }: {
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
  const [{ drafts, kept }] = useState<FeedMemory>(() => ({ drafts: new Map(), kept: { entries: new Map(), steps: new Map() } }));
  const { visual, opening, starts, stops, long, names } = useMemo(() => {
    const visual = keepUnchanged(visualLogSteps(steps), kept);
    return { visual, opening: openingStep(visual), starts: blockStarts(visual), stops: screenshotBlocks(visual),
      long: visual.reduce((count, step) => count + step.entries.length, 0) > LOG_WINDOW_FROM,
      names: captureNames(visual.flatMap(({ entries }) => entries.flatMap(entry => {
        const shots = screenshotsOf(entry);
        return shots === undefined ? [] : [shots];
      }))) };
  }, [steps, kept]);
  const needle = query.trim();
  const { covered = false, data, arrival, placeholder } = area;
  const windowed = visual.length > LOG_WINDOW_FROM && !needle;
  const scroll = useLogScroll(visual, windowed ? "listed" : long ? "near" : "every", stops,
    feedOpening(visual, arrival, initialStepId ?? opening, openingReady));
  const search = useLogSearch(needle, { steps: visual, names }, { searchNotes, suspended: covered || data !== undefined }, scroll);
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
    download: () => downloadLog(visual),
  };
  const { headings, entryTargets, heights, near } = scroll;
  const feed = useMemo(() => ({ id, headings, entryTargets, heights, onDecision, onCancelRun }), [id, headings, entryTargets, heights, onDecision, onCancelRun]);
  const ctx: FeedContext = [feed, starts, windowed ? undefined : near, search, timeNote, afterStep];
  return <ServedDraftsContext.Provider value={drafts}><div className={cn("min-h-0 min-w-0 flex-1 bg-ui-panel font-ui text-body text-ui-primary",
    covered ? "grid grid-cols-1 grid-rows-[auto_auto_auto_minmax(0,1fr)]" : "flex flex-col")}>
    {navigation?.(scroll.jump, tools)}
    {placeholder || <div className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col", covered && "invisible col-start-1 row-start-4", data !== undefined && "invisible")}>
    <CapturePreviewsWithheldContext.Provider value={covered}>{data}</CapturePreviewsWithheldContext.Provider>
    {feedJump(scroll, visual.length === 0)}
    <div className="@container min-w-0 flex-1 px-4 pb-16 pt-5 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info"
      onScroll={scroll.onScroll} onKeyDown={scroll.onKeyDown}
      onFocus={scroll.onFocus} ref={scroll.attachScroller} role="region" aria-label="Run logs" tabIndex={0}>
      <CapturePreviewsWithheldContext.Provider value={covered || data !== undefined}>
        <CaptureNamesContext.Provider value={names}>{feedSteps(visual, windowed, scroll, ctx)}</CaptureNamesContext.Provider>
        {feedEnd(area, visual.length === 0)}
      </CapturePreviewsWithheldContext.Provider>
      <div />
    </div>
    </div>}
  </div></ServedDraftsContext.Provider>;
}
