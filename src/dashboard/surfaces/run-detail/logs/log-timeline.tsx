import { useState } from "react";
import { Check, Circle, Clock, LoaderCircle, Minus, Unplug, X } from "lucide-react";
import { Tooltip } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { LOG_TIMELINE_STYLES, type LogTimelineStage, type LogTimelineState } from "./log-timeline-model.js";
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
  const when = stage.state === "pending" ? undefined : stage.durationLabel ?? stage.time;
  return <div className="log-step-card" data-dense={stage.substeps.length > 12 || undefined}>
    <p className="log-step-card-head"><span className="log-step-card-title">{stage.label}</span><span className="log-step-card-meta">{when === undefined ? label : `${label} · ${when}`}</span></p>
    {stage.substeps.length > 0 && <ol aria-label={`${stage.label} substeps`} className="log-step-card-rows">{stage.substeps.map(substep => {
      const Glyph = GLYPHS[substep.state];
      return <li key={substep.id}>
        <Glyph aria-hidden className={cn("size-3.5 shrink-0", LOG_TIMELINE_STYLES[substep.state].color)} />
        <span className={cn("min-w-0 flex-1 truncate", substep.state === "pending" ? "text-ui-muted" : "text-ui-primary")}>{substep.label}</span>
        {substep.statusLabel !== undefined && <span className="shrink-0 text-ui-muted">{substep.statusLabel}</span>}
        {substep.durationLabel !== undefined && <span className="shrink-0 tabular-nums text-ui-muted">{substep.durationLabel}</span>}
      </li>;
    })}</ol>}
  </div>;
}

function TimelineCell({ stage, align, panel, onJump }: { stage: LogTimelineStage; align: "start" | "end"; panel: HTMLElement | null; onJump: (stepId: string) => void }) {
  const style = LOG_TIMELINE_STYLES[stage.state];
  const label = stage.statusLabel ?? style.label;
  const target = stage.stepId;
  const short = STRIP_LABELS.get(stage.label) ?? stage.label;
  const name = stage.label.toLowerCase().includes(short.toLowerCase()) ? stage.label : `${short} · ${stage.label}`;
  const aria = `${name} · ${label}${stage.time ? ` · ${stage.time}` : ""}${stage.durationLabel ? ` · ${stage.durationLabel}` : ""}`;
  const body = <>
    <span className={cn("flex min-w-0 items-center gap-1.5 text-caption", style.color)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", stage.state === "pending" ? "border border-ui-stroke-control" : "bg-current")} />
      <span data-one-line className="truncate">{short}</span>
    </span>
    <span aria-hidden className={cn("block h-2.5 w-full rounded-sm", style.bar, stage.state === "completed" && "group-hover:brightness-90 group-focus-visible:brightness-90")} />
    {stage.state !== "pending" && (stage.state !== "completed" || stage.durationLabel !== undefined) && <span className={cn("text-caption tabular-nums", stage.state === "completed" ? "text-ui-muted" : style.color)}>{stage.state === "completed" ? stage.durationLabel : label}</span>}
  </>;
  const cls = "group flex w-full min-w-0 flex-col gap-1 rounded-sm bg-transparent px-0.5 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info";
  return <li className="min-w-0">
    <Tooltip side="bottom" align={align} collisionBoundary={panel} variant="card" content={<StepCard stage={stage} label={label} />}>{target !== undefined
      ? <button type="button" aria-label={aria} onClick={() => onJump(target)} className={cn(cls, "cursor-pointer border-0")}>{body}</button>
      : <div aria-label={aria} role="group" tabIndex={0} className={cls}>{body}</div>}</Tooltip>
  </li>;
}

export function LogTimeline({ stages, covered, onJump }: { stages: readonly LogTimelineStage[]; covered?: boolean; onJump: (stepId: string) => void }) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  if (stages.length === 0) return null;
  return <nav ref={setPanel} aria-label="Run timeline" className={cn("shrink-0 border-b border-ui-stroke bg-ui-panel px-4 py-2", covered && "invisible col-start-1 row-start-3")}>
    <ol className="m-0 grid auto-cols-fr grid-flow-col list-none gap-1 p-0">
      {stages.map((stage, index) => <TimelineCell key={stage.id} stage={stage} align={index >= stages.length - 2 ? "end" : "start"} panel={panel} onJump={onJump} />)}
    </ol>
  </nav>;
}
