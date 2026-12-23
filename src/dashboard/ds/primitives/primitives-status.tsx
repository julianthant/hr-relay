import { Pause } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { Tooltip } from "./primitives-core.js";
import { ShadcnBadge } from "./shadcn-badge.js";
import { dsClip, dsIcon, dsRadius, dsText } from "../theme/tokens.js";
import { DS_STATUS, dsStatusAccessibleName, type DsStatus, type DsStatusSpec } from "./status-model.js";

export type DsStatusPillSize = "sm" | "md";

const PILL_SIZE: Record<DsStatusPillSize, string> = {
  sm: "h-[var(--ds-h-xs)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)]",
  md: "h-[var(--ds-h-sm)] px-[var(--ds-space-base)] gap-[var(--ds-space-snug)]",
};

const AGELESS_STATUSES: readonly DsStatus[] = ["verifiedDone", "doneWarnings", "waiting", "parked"];

const EXPLAINED_STATUSES: readonly DsStatus[] = ["doneWarnings", "parked", "interrupted", "cancelled"];

type PillPause = "requested" | "paused" | undefined;

function pillSpec(status: DsStatus, pause: PillPause): DsStatusSpec {
  if (pause === "paused") return { ...DS_STATUS.queued, label: "Paused", icon: Pause, meaning: "Pause recorded. Resume to continue." };
  if (pause === "requested") return { ...DS_STATUS.running, label: "Pausing", meaning: "Pause requested." };
  return DS_STATUS[status];
}

function pillExplanation(status: DsStatus, pause: PillPause, spec: DsStatusSpec): string | undefined {
  if (pause === "paused") return spec.meaning;
  return pause === undefined && EXPLAINED_STATUSES.includes(status) ? spec.meaning : undefined;
}

function pillTones(status: DsStatus, pause: PillPause, queue: boolean, spec: DsStatusSpec) {
  const displayStatus = pause === "paused" ? "queued" : pause === "requested" ? "running" : status;
  const compactAttention = queue && (displayStatus === "waiting" || displayStatus === "failed");
  if (compactAttention) {
    const waiting = status === "waiting";
    const text = waiting ? "text-ui-info font-medium" : "text-ui-danger font-medium";
    const chip = waiting
      ? "bg-[var(--ds-queue-info-bg)] border-[color:var(--ds-queue-info-border)]"
      : "bg-[var(--ds-queue-danger-bg)] border-[color:var(--ds-queue-danger-border)]";
    return { compactAttention, chip, text, iconTone: text };
  }
  const queueRunning = queue && displayStatus === "running";
  const text = queueRunning ? "text-ui-info" : spec.text;
  return { compactAttention, chip: spec.chip, text, iconTone: queueRunning ? text : spec.iconTone };
}

export function StatusPill({
  status,
  age,
  size = "md",
  hideIcon,
  label,
  className,
  presentation = "default",
  pause,
  meaning,
}: {
  status: DsStatus;
  pause?: "requested" | "paused";
  age?: string;
  size?: DsStatusPillSize;
  hideIcon?: boolean;
  label?: string;
  className?: string;
  presentation?: "default" | "queue";
  meaning?: string;
}) {
  const spec = pillSpec(status, pause);
  const Icon = spec.icon;
  const tones = pillTones(status, pause, presentation === "queue", spec);
  const showIcon = !hideIcon && (!spec.pillHideIcon || tones.compactAttention);
  const showAge = Boolean(age) && !AGELESS_STATUSES.includes(status);
  return (
    <Tooltip content={meaning ?? pillExplanation(status, pause, spec)} variant="wrap">
      <ShadcnBadge
        className={cn("inline-flex w-fit shrink-0 items-center border", dsClip.token, dsRadius.sm, dsText.meta, dsText.flush, PILL_SIZE[size], tones.chip, tones.text, className)}
      >
        {showIcon && <Icon aria-hidden className={cn(dsIcon.sm, "shrink-0", tones.iconTone, spec.spin && "animate-spin motion-reduce:animate-none")} />}
        <span className={cn(dsClip.text, label === undefined && spec.labelDecoration)}>
          {label ?? spec.label}
        </span>
        {showAge && (
          <span className={cn(dsText.nums, "shrink-0 opacity-80")} aria-label={`for ${age}`}>
            · {age}
          </span>
        )}
      </ShadcnBadge>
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

export function StatusIcon({
  status,
  className,
}: {
  status: DsStatus;
  className?: string;
}) {
  const spec = DS_STATUS[status];
  const Icon = spec.icon;
  return (
    <Icon
      aria-hidden
      className={cn(
        dsIcon.md,
        "shrink-0",
        spec.soloTone,
        spec.spin && "animate-spin motion-reduce:animate-none",
        className,
      )}
    />
  );
}
