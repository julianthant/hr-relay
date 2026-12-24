import { memo, type ReactNode } from "react";
import { CircleCheck, CircleX, LoaderCircle } from "lucide-react";
import type { DecisionOptionWire } from "../../../../models/dashboard/run-decision.js";
import { ClickLine } from "../../shared/steps/click-line.js";
import { FieldRow, FieldRows } from "../../shared/steps/field-row.js";
import { PageCard, ResultLine } from "../../shared/steps/page-card.js";
import { NoteLine } from "../../shared/steps/note-line.js";
import type { LogEntry, LogScreenshot } from "./log-feed-model.js";
import { LogDecisionBlock } from "./log-decision.js";
import type { LogDecisionAnswer } from "./log-decision-model.js";
import { LogScreenshots, RequiredCaptureStatus } from "./log-screenshots.js";

type EntryOf<K extends LogEntry["kind"]> = Extract<LogEntry, { kind: K }>;
type DecisionHandler = (id: string, option: DecisionOptionWire, answer: LogDecisionAnswer) => void;
type CancelHandler = (entryId: string) => void;

const STEP_STATE_ICON = { done: CircleCheck, active: LoaderCircle, failed: CircleX } as const;

const submitPresentation = (screenshots: readonly LogScreenshot[]) => screenshots.some(shot => shot.boundary === "before-submit" || shot.boundary === "after-submit") ? "submit" as const : undefined;

function TimedRow({ time, children }: { time: string; children: ReactNode }) {
  return <div className="grid min-w-0 grid-cols-[var(--spacing-log-time)_minmax(0,1fr)] items-baseline gap-x-3">
    <time className="text-caption tabular-nums text-ui-muted">{time}</time>
    {children}
  </div>;
}

function logNote(entry: EntryOf<"note">) {
  const Icon = entry.state === undefined ? undefined : STEP_STATE_ICON[entry.state];
  return <NoteLine message={entry.message} tone={entry.tone} announce={entry.announce} announceKey={entry.id}
    icon={Icon === undefined ? undefined : <Icon aria-hidden className="size-3.5 self-start translate-y-0.5" />} />;
}

function decisionEntry(entry: EntryOf<"decision">, timeInStep: boolean, onDecision?: DecisionHandler, onCancelRun?: CancelHandler) {
  const { decision } = entry;
  if (decision.title === "Screenshot" && decision.state === "recorded" && decision.screenshots) return <LogScreenshots screenshots={decision.screenshots} presentation={submitPresentation(decision.screenshots)} />;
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
    {logNote(entry)}{entry.captureFailure && <RequiredCaptureStatus state={entry.captureFailure} />}
  </div>;
  return timeInStep ? note : <TimedRow time={entry.time}>{note}</TimedRow>;
}

function entryBody(entry: LogEntry, timeInStep: boolean, onDecision?: DecisionHandler, onCancelRun?: CancelHandler) {
  switch (entry.kind) {
    case "decision": return decisionEntry(entry, timeInStep, onDecision, onCancelRun);
    case "fields": return fieldsEntry(entry);
    case "click": return <ClickLine label={entry.label} />;
    case "note": return noteEntry(entry, timeInStep);
  }
}

export const LogEntryView = memo(function LogEntryView({ entry, timeInStep, onDecision, onCancelRun }: {
  entry: LogEntry;
  timeInStep: boolean;
  onDecision?: DecisionHandler;
  onCancelRun?: CancelHandler;
}) {
  const screenshots = entry.kind === "fields" || entry.kind === "click" ? entry.screenshots : undefined;
  return <>
    {entryBody(entry, timeInStep, onDecision, onCancelRun)}
    {screenshots && <LogScreenshots screenshots={screenshots} presentation={submitPresentation(screenshots)} />}
  </>;
});
