import { Tooltip } from "../../ds/ui.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, STARTING_LABEL, isNeedsDuo, isStarting, type QueueSurfaceWire } from "../queue/queue-model.js";
import { useContext } from "react";
import { OperatorLabelContext } from "../../state/operator-label.js";
import { cn } from "../../lib/class-names.js";
import { dsText } from "../../ds/theme/tokens.js";

export function DryRunMark({ className, title = "Dry run: nothing is written." }: { className?: string; title?: string }) {
  return <Tooltip content={title} variant="wrap"><span
    className={cn("inline-flex h-5 shrink-0 items-center rounded-md border border-[color:var(--ds-rehearsal-fg)] px-1.5 text-[11px] font-semibold uppercase leading-none tracking-[var(--ds-tracking-caps)] text-[color:var(--ds-rehearsal-fg)]", className)}>
    Dry run</span></Tooltip>;
}

export function StartedByLine({ surface, className, wrap = false }: { surface: Pick<QueueSurfaceWire, "startedBy">; className?: string; wrap?: boolean }) {
  const operator = useContext(OperatorLabelContext);
  if (surface.startedBy === undefined) return null;
  const text = `Started by the assistant for ${operator}${surface.startedBy.readOnly ? " · read only" : ""}`;
  return <Tooltip content={text} whenCut><span data-started-by
    className={cn(dsText.meta, "min-w-0 text-[color:var(--ds-fg-muted)]", wrap ? "block break-words" : "truncate", className)}>{text}</span></Tooltip>;
}

function heldResumeReason({ pauseControl, liveMessage }: QueueSurfaceWire): string | undefined {
  return pauseControl?.state === "paused" && pauseControl.command === undefined && liveMessage.state === "present" ? liveMessage.value : undefined;
}

export function RunStateChips({ row }: { row: QueueSurfaceWire }) {
  const status = dsStatusOf(row.status);
  return <>
    {row.dryRun && <DryRunMark />}
    <StatusBadge status={status} pauseControl={row.pauseControl} interrupt={row.interrupt} cancelledBy={row.cancelledBy} presentation="queue"
      {...(isNeedsDuo(row) ? { label: NEEDS_DUO_LABEL, meaning: NEEDS_DUO_MEANING } : isStarting(row) ? { label: STARTING_LABEL } : heldResumeReason(row) !== undefined ? { meaning: heldResumeReason(row) } : {})} />
  </>;
}
