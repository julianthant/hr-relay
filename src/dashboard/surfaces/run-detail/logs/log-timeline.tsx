import { useState } from "react";
import { Check, Circle, Clock, LoaderCircle, Minus, X } from "lucide-react";
import { Tooltip } from "../../../ds/ui.js";
import { cn } from "../../../lib/utils.js";
import { LOG_TIMELINE_BAR, type LogTimelineStage, type LogTimelineState } from "./log-timeline-model.js";
import "./log-presentation.css";

const GLYPHS: Readonly<Record<LogTimelineState, typeof Check>> = { completed: Check, active: LoaderCircle, waiting: Clock, failed: X, pending: Circle, skipped: Minus, cancelled: Minus };
const GLYPH_COLOR: Readonly<Record<LogTimelineState, string>> = { completed: "text-ui-positive", active: "text-ui-info", waiting: "text-ui-warning", failed: "text-ui-danger", pending: "text-ui-muted", skipped: "text-ui-muted", cancelled: "text-ui-muted" };

function StepCard({ stage, label }: { stage: LogTimelineStage; label: string }) {
  const when = stage.state === "pending" ? undefined : stage.durationLabel ?? stage.time;
  return <div className="log-step-card" data-dense={stage.substeps.length > 12 || undefined}>
    <p className="log-step-card-head"><span className="log-step-card-title">{stage.label}</span><span className="log-step-card-meta">{when === undefined ? label : `${label} · ${when}`}</span></p>
    {stage.substeps.length > 0 && <ol aria-label={`${stage.label} substeps`} className="log-step-card-rows">{stage.substeps.map(substep => {
      const Glyph = GLYPHS[substep.state];
      return <li key={substep.id}>
        <Glyph aria-hidden className={cn("size-3.5 shrink-0", GLYPH_COLOR[substep.state])} />
        <span className={cn("min-w-0 flex-1 truncate", substep.state === "pending" ? "text-ui-muted" : "text-ui-primary")}>{substep.label}</span>
        {substep.durationLabel !== undefined && <span className="shrink-0 tabular-nums text-ui-muted">{substep.durationLabel}</span>}
      </li>;
    })}</ol>}
  </div>;
}

/** One equal-width bar per planned step under the header; the bar carries the state, the label names the step. */
export function LogTimeline({ stages, onJump }: { stages: readonly LogTimelineStage[]; onJump: (stepId: string) => void }) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  if (stages.length === 0) return null;
  return <nav ref={setPanel} aria-label="Run timeline" className="shrink-0 border-b border-ui-stroke px-4 py-3">
    <ol className="m-0 grid auto-cols-fr grid-flow-col list-none gap-1 p-0">
      {stages.map((stage, index) => {
        const state = stage.statusLabel ?? stage.state;
        const target = stage.stepId;
        const body = <><span aria-hidden className={cn("block h-1.5 rounded-sm", LOG_TIMELINE_BAR[stage.state])} />
          <span data-one-line className={cn("mt-2 block truncate text-caption", stage.state === "waiting" ? "text-ui-warning" : stage.state === "active" ? "text-ui-primary" : "text-ui-muted")}>{stage.label}</span></>;
        return <li key={stage.id} className="min-w-0">
          <Tooltip side="bottom" align={index >= stages.length - 2 ? "end" : "start"} collisionBoundary={panel} variant="card" content={<StepCard stage={stage} label={state} />}>{target !== undefined ? <button type="button" aria-label={`${stage.label} · ${state}`} onClick={() => onJump(target)} className="block w-full min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info">{body}</button>
            : <div aria-label={`${stage.label} · ${state}`} role="group" tabIndex={0} className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info">{body}</div>}</Tooltip>
        </li>;
      })}
    </ol>
  </nav>;
}
