import { cn } from "../../lib/class-names.js";
import { Tooltip } from "./primitives-core.js";
import { dsClip, dsText } from "../theme/tokens.js";
import { DS_STATUS, dsStatusAccessibleName, statusExplanation, type DsStatus } from "./status-model.js";

export type DsStatusPillSize = "sm" | "md";

const AGELESS_STATUSES: readonly DsStatus[] = ["verifiedDone", "doneWarnings", "waiting", "parked"];

const PAUSE = {
  paused: { status: "queued", label: "Paused", meaning: "Pause recorded. Resume to continue." },
  requested: { status: "running", label: "Pausing", meaning: "Pause requested." },
} as const;

export function StatusPill({ status, age, size, label, pause, meaning, dot }: {
  status: DsStatus;
  pause?: keyof typeof PAUSE;
  age?: string;
  size?: DsStatusPillSize;
  label?: string;
  meaning?: string;
  dot?: DsStatus;
}) {
  const paused = pause && PAUSE[pause];
  const spec = paused ?? DS_STATUS[status];
  const explanation = meaning ?? (paused ? paused.meaning : statusExplanation(status));
  return (
    <Tooltip content={explanation} variant="wrap">
      <span className={cn("inline-flex shrink-0 items-center gap-2 text-ui-primary", dsClip.token, dsText.meta, dsText.flush,
        size === "sm" ? "h-[var(--ds-h-xs)]" : "h-[var(--ds-h-sm)]")}>
        <span aria-hidden className="ds-table-dot"><StatusDot status={paused ? paused.status : dot ?? status} /></span>
        <span className={dsClip.text}>{label ?? spec.label}</span>
        {status === "doneWarnings" && !paused && label === undefined && <span className="sr-only"> with warnings</span>}
        {age && !AGELESS_STATUSES.includes(status) && (
          <span className={cn(dsText.nums, "shrink-0 text-ui-secondary")} aria-label={`for ${age}`}>· {age}</span>
        )}
      </span>
    </Tooltip>
  );
}

export function StatusDot({
  status,
  className,
}: {
  status: DsStatus;
  className?: string;
}) {
  const spec = DS_STATUS[status];
  const shape =
    spec.tier === "solid"
      ? cn("size-2", spec.dot)
      : spec.tier === "ghost"
        ? cn("size-1.5 border bg-transparent opacity-70", spec.dotBorder)
        : cn("size-1.5 border-2 bg-transparent", spec.dotBorder);
  return (
    <span
      role="img"
      aria-label={dsStatusAccessibleName(status)}
      className={cn("inline-block shrink-0 rounded-full", shape, className)}
    />
  );
}
