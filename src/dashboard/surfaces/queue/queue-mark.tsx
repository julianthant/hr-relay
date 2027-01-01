import { Pause } from "lucide-react";
import { Tooltip } from "../../ds/ui.js";
import { cn } from "../../lib/class-names.js";
import { PROPOSED_STATUS, type ProposedStatus } from "../shared/status/status-model.js";

export function QueueMark({ status, paused, label, timing }: { status: ProposedStatus; paused: boolean; label?: string; timing?: string }) {
  const spec = PROPOSED_STATUS[paused ? "queued" : status];
  const Icon = paused ? Pause : spec.icon;
  const text = paused ? "Paused" : label ?? spec.accessibleLabel;
  return <Tooltip content={timing === undefined ? text : `${text}${timing}`}><span data-queue-mark={status} className="inline-flex size-4 shrink-0 items-center justify-center">
    <Icon aria-hidden strokeWidth={1.75} className={cn("size-3.5", spec.iconClass, status === "running" && !paused && "animate-spin motion-reduce:animate-none")} />
    <span className="sr-only">{text}</span>
  </span></Tooltip>;
}
