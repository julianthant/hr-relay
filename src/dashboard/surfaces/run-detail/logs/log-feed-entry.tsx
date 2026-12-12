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
type EntryHandlers = Readonly<{ onDecision?: (id: string, option: DecisionOptionWire, answer: LogDecisionAnswer) => void; onCancelRun?: (entryId: string) => void }>;

const STEP_STATE_ICON = { done: CircleCheck, active: LoaderCircle, failed: CircleX } as const;

const submitPresentation = (screenshots: readonly LogScreenshot[]) => screenshots.some(shot => shot.boundary === "before-submit" || shot.boundary === "after-submit") ? "submit" as const : undefined;

function LogNote({ entry }: { entry: EntryOf<"note"> }) {
  const Icon = entry.state === undefined ? undefined : STEP_STATE_ICON[entry.state];
  return <NoteLine message={entry.message} tone={entry.tone} announce={entry.announce} announceKey={entry.id}
    icon={Icon === undefined ? undefined : <Icon aria-hidden className="size-3.5 self-start translate-y-0.5" />} />;
}

function DecisionEntry({ entry, timeInStep, onDecision, onCancelRun }: { entry: EntryOf<"decision">; timeInStep: boolean } & EntryHandlers) {
  const { decision } = entry;
  if (decision.title === "Screenshot" && decision.state === "recorded" && decision.screenshots) return <LogScreenshots screenshots={decision.screenshots} presentation={submitPresentation(decision.screenshots)} />;
  const block = <LogDecisionBlock decision={decision} onAnswer={onDecision ? (option, answer) => onDecision(entry.id, option, answer) : undefined} onCancel={onCancelRun ? () => onCancelRun(entry.id) : undefined} />;
  if (timeInStep) return block;
  return <div className="grid min-w-0 grid-cols-[var(--spacing-log-time)_minmax(0,1fr)] gap-x-3"><time className="pt-4 text-caption tabular-nums text-ui-muted">{entry.time}</time>{block}</div>;
}

function FieldsEntry({ entry }: { entry: EntryOf<"fields"> }) {
  const framed = entry.title !== undefined || entry.result !== undefined;
  return <PageCard className="[--ds-surface-1:var(--ui-table)]" title={entry.title} bare={!framed}>
    <FieldRows padded={framed}>
      {entry.fields.map(field => <FieldRow key={field.id} kind={field.kind} label={field.label} value={field.value} unread={field.unread} mark={field.mark} />)}
    </FieldRows>
    {entry.result && <ResultLine value={entry.result} />}
  </PageCard>;
}

function NoteEntry({ entry }: { entry: EntryOf<"note"> }) {
  return <div className="grid min-w-0 grid-cols-[var(--spacing-log-time)_minmax(0,1fr)] gap-x-3"><time className="pt-2 text-caption tabular-nums text-ui-muted">{entry.time}</time><div className="min-w-0" data-log-note-message={entry.indexedMessage && entry.captureFailure === undefined ? entry.id : undefined}><LogNote entry={entry} />{entry.captureFailure && <RequiredCaptureStatus state={entry.captureFailure} />}</div></div>;
}

function EntryBody({ entry, timeInStep, onDecision, onCancelRun }: { entry: LogEntry; timeInStep: boolean } & EntryHandlers) {
  switch (entry.kind) {
    case "decision": return <DecisionEntry entry={entry} timeInStep={timeInStep} onDecision={onDecision} onCancelRun={onCancelRun} />;
    case "fields": return <FieldsEntry entry={entry} />;
    case "click": return <ClickLine label={entry.label} />;
    case "note": return <NoteEntry entry={entry} />;
  }
}

export function LogEntryView({ entry, timeInStep, onDecision, onCancelRun }: { entry: LogEntry; timeInStep: boolean } & EntryHandlers) {
  const screenshots = entry.kind === "fields" || entry.kind === "click" ? entry.screenshots : undefined;
  return <>
    <EntryBody entry={entry} timeInStep={timeInStep} onDecision={onDecision} onCancelRun={onCancelRun} />
    {screenshots && <LogScreenshots screenshots={screenshots} presentation={submitPresentation(screenshots)} />}
  </>;
}
