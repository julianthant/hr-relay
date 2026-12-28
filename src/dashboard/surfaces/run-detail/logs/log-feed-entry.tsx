import { memo, useContext, type ReactNode, type RefObject } from "react";
import { CircleCheck, CircleX, LoaderCircle } from "lucide-react";
import type { DecisionOptionWire } from "../../../../models/dashboard/run-decision.js";
import { ClickLine } from "../../shared/steps/click-line.js";
import { FieldRow, FieldRows } from "../../shared/steps/field-row.js";
import { PageCard, ResultLine } from "../../shared/steps/page-card.js";
import { NoteLine } from "../../shared/steps/note-line.js";
import { StepFrame } from "../../shared/steps/step-frame.js";
import { cn } from "../../../lib/class-names.js";
import type { LogEntry, LogStep } from "./log-feed-model.js";
import { LiveLogContext } from "./log-timeline-model.js";
import { LogDecisionBlock } from "./log-decision.js";
import type { LogDecisionAnswer } from "./log-decision-model.js";
import { LogScreenshots, RequiredCaptureStatus } from "./log-screenshots.js";
import { submitPresentation } from "./log-screenshots-model.js";
import { alwaysDrawn, BLOCK_ENTRIES, blockCount, gapHeight, onlyScreenshots } from "./log-feed-text.js";

type EntryOf<K extends LogEntry["kind"]> = Extract<LogEntry, { kind: K }>;
export type LogDecisionHandler = (id: string, option: DecisionOptionWire, answer: LogDecisionAnswer) => void;
type CancelHandler = (entryId: string) => void;

const STEP_STATE_ICON = { done: CircleCheck, active: LoaderCircle, failed: CircleX } as const;

function TimedRow({ time, children }: { time: string; children: ReactNode }) {
  return <div className="grid min-w-0 grid-cols-[var(--spacing-log-time)_minmax(0,1fr)] items-baseline gap-x-3">
    <time className="text-caption tabular-nums text-ui-muted">{time}</time>
    {children}
  </div>;
}

function LogNote({ entry }: { entry: EntryOf<"note"> }) {
  const spin = useContext(LiveLogContext) && entry.state === "active" && !entry.historical;
  const Icon = entry.state === undefined ? undefined : STEP_STATE_ICON[entry.state];
  return <NoteLine message={entry.message} tone={entry.tone} announce={entry.announce} announceKey={entry.id}
    icon={Icon === undefined ? undefined : <Icon aria-hidden className={cn("size-3.5 self-start translate-y-0.5", spin && "animate-spin motion-reduce:animate-none")} />} />;
}

function decisionEntry(entry: EntryOf<"decision">, timeInStep: boolean, onDecision?: LogDecisionHandler, onCancelRun?: CancelHandler) {
  const { decision } = entry;
  if (decision.screenshots && onlyScreenshots(decision)) return <LogScreenshots screenshots={decision.screenshots} presentation={submitPresentation(decision.screenshots)} />;
  const block = <LogDecisionBlock decision={decision} command={entry.command}
    onAnswer={onDecision && !entry.disabled ? (option, answer) => onDecision(entry.id, option, answer) : undefined}
    onCancel={onCancelRun ? () => onCancelRun(entry.id) : undefined} />;
  if (timeInStep) return block;
  return <TimedRow time={entry.time}>{block}</TimedRow>;
}

function fieldsEntry(entry: EntryOf<"fields">) {
  const framed = entry.title !== undefined || entry.result !== undefined;
  return <PageCard className="[--ds-surface-1:var(--ui-fill)]" title={entry.title} bare={!framed}>
    <FieldRows padded={framed}>
      {entry.fields.map(field => <FieldRow key={field.id} kind={field.kind} label={field.label} value={field.value} unread={field.unread} mark={field.mark} />)}
    </FieldRows>
    {entry.result && <ResultLine value={entry.result} />}
  </PageCard>;
}

function noteEntry(entry: EntryOf<"note">, timeInStep: boolean) {
  const note = <div className="min-w-0" data-log-note-message={entry.indexedMessage && entry.captureFailure === undefined ? entry.id : undefined}>
    <LogNote entry={entry} />{entry.captureFailure && <RequiredCaptureStatus state={entry.captureFailure} />}
  </div>;
  return timeInStep ? note : <TimedRow time={entry.time}>{note}</TimedRow>;
}

function entryBody(entry: LogEntry, timeInStep: boolean, onDecision?: LogDecisionHandler, onCancelRun?: CancelHandler) {
  switch (entry.kind) {
    case "decision": return decisionEntry(entry, timeInStep, onDecision, onCancelRun);
    case "fields": return fieldsEntry(entry);
    case "click": return <ClickLine label={entry.label} />;
    case "note": return noteEntry(entry, timeInStep);
  }
}

const LogEntryView = memo(function LogEntryView({ entry, timeInStep, onDecision, onCancelRun }: {
  entry: LogEntry;
  timeInStep: boolean;
  onDecision?: LogDecisionHandler;
  onCancelRun?: CancelHandler;
}) {
  const screenshots = entry.kind === "fields" || entry.kind === "click" ? entry.screenshots : undefined;
  return <>
    {entryBody(entry, timeInStep, onDecision, onCancelRun)}
    {screenshots && <LogScreenshots screenshots={screenshots} presentation={submitPresentation(screenshots)} />}
  </>;
});

type LogTargets = Readonly<{ headings: RefObject<Map<string, HTMLHeadingElement>>; entryTargets: RefObject<Map<string, HTMLDivElement>> }>;
export type StepFeed = LogTargets & Readonly<{ id: string; heights: ReadonlyMap<string, number>; onDecision?: LogDecisionHandler; onCancelRun?: CancelHandler }>;

function track<T>(targets: RefObject<Map<string, T>>, key: string, node: T | null): void {
  if (node) targets.current.set(key, node);
  else targets.current.delete(key);
}

function stepEntry(step: LogStep, entry: LogEntry, first: boolean, { entryTargets, onDecision, onCancelRun }: StepFeed) {
  const answered = entry.kind === "decision" && entry.decision.answered;
  const handlers = entry.kind === "decision" ? { onDecision, onCancelRun } : undefined;
  const focusable = entry.kind === "decision" && !answered || step.header === false && first;
  return <div key={entry.id}
    ref={node => track(entryTargets, JSON.stringify([step.id, entry.id]), node)}
    tabIndex={focusable ? -1 : undefined}
    className={cn("rounded-lg", answered ? "outline-none" : "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info")}>
    <LogEntryView entry={entry} {...handlers} timeInStep={first && (entry.kind !== "note" || step.header === false)} />
  </div>;
}

function stepBlock(step: LogStep, block: number, near: boolean, feed: StepFeed) {
  if (step.entries.length === 0) return <div key={block} data-log-block="" />;
  const start = block * BLOCK_ENTRIES;
  const entries = step.entries.slice(start, start + BLOCK_ENTRIES), { id } = entries[0];
  const drawn = near || alwaysDrawn(entries);
  const gap = drawn ? undefined : { role: "group", "aria-label": `Entries ${start + 1} to ${start + entries.length} of ${step.entries.length}`,
    style: { height: feed.heights.get(id) ?? gapHeight(entries) } };
  return <div key={block} data-log-block={id} className="flex min-w-0 flex-col gap-3" {...gap}>
    {drawn && entries.map((entry, index) => stepEntry(step, entry, start + index === 0, feed))}
  </div>;
}

export const StepGap = memo(function StepGap({ step, feed }: { step: LogStep; feed: StepFeed }) {
  return <div role="group" aria-label={`${step.time} ${step.title}`} className="flex flex-col gap-3 border-b border-transparent py-5 first:pt-0">
    {step.header !== false && <div className="mb-1 h-5" />}
    {Array.from({ length: blockCount(step) }, (_, block) => stepBlock(step, block, false, feed))}
  </div>;
});

export const FeedStep = memo(function FeedStep({ step, feed, className, after, from, to, kept }: {
  step: LogStep;
  feed: StepFeed;
  className: string;
  after?: ReactNode;
  from: number;
  to: number;
  kept: string;
}) {
  const others = kept.split(",");
  return <StepFrame leading={step.time} title={step.title} system={step.system}
    titleId={`${feed.id}-${step.id}`} headerHidden={step.header === false} titleRef={node => track(feed.headings, step.id, node)}
    className={className} after={after}>
    {Array.from({ length: blockCount(step) }, (_, block) =>
      stepBlock(step, block, block >= from && block < to || others.includes(String(block)), feed))}
  </StepFrame>;
});
