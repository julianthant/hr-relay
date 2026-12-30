import { useState } from "react";
import { Check, Circle, Clock, LoaderCircle, Minus, Unplug, X } from "lucide-react";
import { Tooltip } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { LOG_TIMELINE_STYLES, type LogTimelineStage, type LogTimelineState } from "./log-timeline-model.js";
import "./log-presentation.css";

const GLYPHS: Readonly<Record<LogTimelineState, typeof Check>> = {
  completed: Check, active: LoaderCircle, waiting: Clock, parked: Clock, interrupted: Unplug, cancelling: LoaderCircle,
  failed: X, pending: Circle, unrecorded: Circle, skipped: Minus, cancelled: Minus,
};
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
      const status = substep.statusLabel ?? (stage.state === "parked" && substep.state === "parked" ? LOG_TIMELINE_STYLES.parked.label : undefined);
      return <li key={substep.id}>
        <Glyph aria-hidden className={cn("size-3.5 shrink-0", LOG_TIMELINE_STYLES[substep.state].color)} />
        <span className={cn("min-w-0 flex-1 truncate", substep.state === "pending" ? "text-ui-muted" : "text-ui-primary")}>{substep.label}</span>
        {status !== undefined && <span className="shrink-0 text-ui-muted">{status}</span>}
        {substep.durationLabel !== undefined && <span className="shrink-0 tabular-nums text-ui-muted">{substep.durationLabel}</span>}
      </li>;
    })}</ol>}
  </div>;
}

function fitWord(word: HTMLSpanElement | null) {
  const cell = word?.closest(".log-word, .log-meta");
  if (!word || !cell) return undefined;
  const observer = new ResizeObserver(() => {
    word.toggleAttribute("data-wide", word.scrollWidth >= cell.clientWidth);
  });
  observer.observe(cell);
  observer.observe(word);
  return () => observer.disconnect();
}

function TimelineCell({ stage, current, align, panel, onJump }: {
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
  const aria = [name, label, stage.time, stage.durationLabel].filter(Boolean).join(" · ");
  const trigger = { "aria-label": aria, "aria-current": current ? "step" as const : undefined, "data-hover-label": short };
  const meta = stage.state === "completed" ? stage.durationLabel : stage.state === "pending" ? undefined : label;
  const body = <>
    <span className={cn("log-word text-caption", style.color)}>
      <span ref={fitWord} data-one-line>{short}</span>
    </span>
    <span aria-hidden className={style.bar} />
    {meta && <span className={cn("log-meta text-caption tabular-nums", stage.state === "completed" ? "text-ui-muted" : style.color)}>
      <span data-step={short}><span ref={fitWord}>{meta}</span></span>
    </span>}
  </>;
  return <li className="log-cell" data-stage={stage.state}>
    <Tooltip side="bottom" align={align} collisionBoundary={panel} variant="card" content={<StepCard stage={stage} label={label} />}>{target !== undefined
      ? <button type="button" {...trigger} onClick={() => onJump(target)} className="group cursor-pointer border-0">{body}</button>
      : <div {...trigger} role="group" tabIndex={0} className="group">{body}</div>}</Tooltip>
  </li>;
}

export function LogTimeline({ stages, covered, onJump }: { stages: readonly LogTimelineStage[]; covered?: boolean; onJump: (stepId: string) => void }) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  if (stages.length === 0) return null;
  const current = stages.find(stage => stage.state === "parked")
    ?? stages.find(stage => stage.state === "active")
    ?? stages.find(stage => ["waiting", "cancelling", "interrupted", "failed"].includes(stage.state));
  return <nav ref={setPanel} aria-label="Run timeline" className={cn("shrink-0 border-b border-ui-stroke bg-ui-panel px-4 py-2", covered && "invisible col-start-1 row-start-3")}>
    <ol className="log-strip">
      {stages.map((stage, index) => <TimelineCell key={stage.id} stage={stage} current={stage === current}
        align={index >= stages.length - 2 ? "end" : "start"} panel={panel} onJump={onJump} />)}
    </ol>
  </nav>;
}
