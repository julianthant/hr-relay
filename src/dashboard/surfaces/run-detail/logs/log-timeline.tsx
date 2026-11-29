import { cn } from "../../../lib/utils.js";
import { LOG_TIMELINE_BAR, type LogTimelineStage } from "./log-timeline-model.js";

/** One equal-width bar per planned step under the header; the bar carries the state, the label names the step. */
export function LogTimeline({ stages, onJump }: { stages: readonly LogTimelineStage[]; onJump: (stepId: string) => void }) {
  if (stages.length === 0) return null;
  return <nav aria-label="Run timeline" className="shrink-0 border-b border-ui-stroke px-4 py-3">
    <ol className="m-0 grid auto-cols-fr grid-flow-col list-none gap-1 p-0">
      {stages.map(stage => {
        const state = stage.statusLabel ?? stage.state;
        const target = stage.stepId;
        const body = <><span aria-hidden className={cn("block h-1.5 rounded-sm", LOG_TIMELINE_BAR[stage.state])} />
          <span data-one-line className={cn("mt-2 block truncate text-caption", stage.state === "waiting" ? "text-ui-warning" : stage.state === "active" ? "text-ui-primary" : "text-ui-muted")}>{stage.label}</span></>;
        return <li key={stage.id} className="min-w-0" title={stage.label}>
          {target !== undefined ? <button type="button" aria-label={`${stage.label} · ${state}`} onClick={() => onJump(target)} className="block w-full min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info">{body}</button>
            : <div aria-label={`${stage.label} · ${state}`} role="group">{body}</div>}
        </li>;
      })}
    </ol>
  </nav>;
}
