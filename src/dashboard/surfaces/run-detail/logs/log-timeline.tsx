import { useContext, useId, useState } from "react";
import { Check, Circle, Clock, LoaderCircle, Minus, Unplug, X } from "lucide-react";
import { Tooltip } from "../../../ds/ui.js";
import { formatDuration } from "../../../lib/date-format.js";
import { cn } from "../../../lib/class-names.js";
import { useDuoElapsed } from "./duo-wait-model.js";
import { inProgress, LiveLogContext, LOG_TIMELINE_STYLES, type LogTimelineStage, type LogTimelineState } from "./log-timeline-model.js";
import "./log-presentation.css";

const GLYPHS: Readonly<Record<LogTimelineState, typeof Check>> = { completed: Check, active: LoaderCircle, waiting: Clock, parked: Clock, interrupted: Unplug, cancelling: LoaderCircle, failed: X, pending: Circle, skipped: Minus, cancelled: Minus };
const STRIP_LABELS = new Map([
  ["Identity check", "Check"],
  ["Identity approval", "Approve"],
  ["Kuali extraction", "Extract"],
  ["Kronos timecard", "Timecard"],
  ["Pending terminations", "Terminations"],
  ["UCPath transaction", "UCPath"],
  ["Kuali finalization", "Finalize"],
]);

function StepCard({ stage, label }: { stage: LogTimelineStage; label: string }) {
  const live = useContext(LiveLogContext) && inProgress(stage.state);
  const when = stage.state === "pending" && stage.statusLabel === undefined ? undefined : stage.durationLabel ?? stage.time;
  return <div className="log-step-card" data-dense={stage.substeps.length > 12 || undefined}>
    <p className="log-step-card-head"><span className="log-step-card-title">{stage.label}</span><span className="log-step-card-meta">{when === undefined ? label : `${label} · ${when}`}</span></p>
    {stage.substeps.length > 0 && <ol aria-label={`${stage.label} substeps`} className="log-step-card-rows">{stage.substeps.map(substep => {
      const Glyph = GLYPHS[substep.state];
      return <li key={substep.id}>
        <Glyph aria-hidden className={cn("size-3.5 shrink-0", LOG_TIMELINE_STYLES[substep.state].color,
          live && inProgress(substep.state) && "animate-spin motion-reduce:animate-none")} />
        <span className={cn("min-w-0 flex-1 truncate", substep.state === "pending" ? "text-ui-muted" : "text-ui-primary")}>{substep.label}</span>
        {substep.statusLabel !== undefined && <span className="shrink-0 text-ui-muted">{substep.statusLabel}</span>}
        {substep.durationLabel !== undefined && <span className="shrink-0 tabular-nums text-ui-muted">{substep.durationLabel}</span>}
      </li>;
    })}</ol>}
  </div>;
}

function fitWord(word: HTMLSpanElement | null) {
  const cell = word?.parentElement;
  if (!word || !cell) return undefined;
  const observer = new ResizeObserver(() => {
    word.toggleAttribute("data-wide", word.getBoundingClientRect().width > cell.getBoundingClientRect().width);
  });
  observer.observe(cell);
  observer.observe(word);
  return () => observer.disconnect();
}

function DuoTimer({ wait, id }: { wait: NonNullable<LogTimelineStage["duoWait"]>; id: string }) {
  const seconds = useDuoElapsed(wait);
  return <span ref={fitWord}>Duo <span id={id}>· <time dateTime={`PT${seconds}S`}>{formatDuration(seconds)}</time></span></span>;
}

function stepTrigger(stage: LogTimelineStage, name: string, label: string, timerId: string | undefined) {
  const details = [stage.time, stage.durationLabel].filter(Boolean).join(" · ");
  const aria = [name, label, timerId ? undefined : details].filter(Boolean).join(" · ");
  if (!timerId) return { trigger: { "aria-label": aria }, details };
  const id = `${timerId}-step`;
  const labelledBy = [id, timerId, details && `${timerId}-details`].filter(Boolean).join(" ");
  return { trigger: { id, "aria-label": aria, "aria-labelledby": labelledBy }, details };
}

function stepMeta(stage: LogTimelineStage, label: string) {
  if (stage.state === "completed") return stage.durationLabel;
  return stage.state === "pending" ? stage.statusLabel : label;
}

function TimelineCell({ stage, current, align, panel, onJump, timerId }: {
  timerId: string;
  stage: LogTimelineStage;
  current: boolean;
  align: "start" | "end";
  panel: HTMLElement | null;
  onJump: (stepId: string) => void;
}) {
  const style = LOG_TIMELINE_STYLES[stage.state];
  const label = stage.statusLabel ?? style.label;
  const target = stage.stepId;
  const short = STRIP_LABELS.get(stage.label) ?? stage.label;
  const name = stage.label.toLowerCase().includes(short.toLowerCase()) ? stage.label : `${short} · ${stage.label}`;
  const wait = current && stage.state === "waiting" ? stage.duoWait : undefined;
  const { trigger, details } = stepTrigger(stage, name, label, wait && timerId);
  const attributes = { ...trigger, "aria-current": current ? "step" as const : undefined, "data-hover-label": short };
  const meta = stepMeta(stage, label);
  const body = <>
    <span className={cn("log-word text-caption", style.color)}>
      <span className="block truncate" data-one-line>{short}</span>
    </span>
    <span aria-hidden className={style.bar} />
    {meta && <span className={cn("log-meta text-caption tabular-nums", stage.state === "completed" ? "text-ui-muted" : style.color)}>
      {wait ? <DuoTimer wait={wait} id={timerId} /> : <span ref={fitWord}>{meta}</span>}
    </span>}
    {wait && details && <span hidden id={`${timerId}-details`}>· {details}</span>}
  </>;
  return <li className="log-cell" data-stage={stage.state} data-duo-wait={wait && align}>
    <Tooltip side="bottom" align={align} collisionBoundary={panel} variant="card" content={<StepCard stage={stage} label={label} />}>{target !== undefined
      ? <button type="button" {...attributes} onClick={() => onJump(target)} className="group cursor-pointer border-0">{body}</button>
      : <div {...attributes} role="group" tabIndex={0} className="group">{body}</div>}</Tooltip>
  </li>;
}

export function LogTimeline({ stages, covered, onJump }: { stages: readonly LogTimelineStage[]; covered?: boolean; onJump: (stepId: string) => void }) {
  const timerId = useId();
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  if (stages.length === 0) return null;
  const current = stages.find(stage => stage.state === "active")
    ?? stages.find(stage => ["waiting", "parked", "cancelling", "interrupted", "failed"].includes(stage.state));
  return <nav ref={setPanel} aria-label="Run timeline" className={cn("shrink-0 border-b border-ui-stroke bg-ui-panel px-4 py-2", covered && "invisible col-start-1 row-start-3")}>
    <ol className="log-strip">
      {stages.map((stage, index) => <TimelineCell key={stage.id} timerId={timerId} stage={stage} current={stage === current}
        align={index >= stages.length - 2 ? "end" : "start"} panel={panel} onJump={onJump} />)}
    </ol>
  </nav>;
}
