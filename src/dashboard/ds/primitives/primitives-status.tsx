import type { ComponentType, SVGProps } from "react";
import {
  Ban,
  CheckCircle2,
  CircleAlert,
  CircleStop,
  Clock,
  Loader2,
  PauseCircle,
  Unplug,
  Pause,
  TriangleAlert,
  UserRoundSearch,
} from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { ShadcnBadge } from "./shadcn-badge.js";
import { dsClip, dsIcon, dsRadius, dsText } from "../theme/tokens.js";
import { DISPLAY_STATUS_LABELS } from "../../../models/dashboard/status-vocabulary.js";
import type { queueDisplayOf } from "../../../models/dashboard/status-vocabulary.js";


export type DsStatus = ReturnType<typeof queueDisplayOf>;

export type DsStatusTier = "solid" | "dashed" | "tinted" | "outline" | "ghost";

export interface DsStatusSpec {
  label: string;
  accessibleLabel?: string;
  tier: DsStatusTier;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  chip: string;
  text: string;
  iconTone: string;
  soloTone: string;
  dot: string;
  dotBorder: string;
  labelDecoration?: string;
  spin?: boolean;
  pillHideIcon?: boolean;
  meaning: string;
}

export const DS_STATUS: Record<DsStatus, DsStatusSpec> = {
  waiting: {
    label: DISPLAY_STATUS_LABELS.waiting,
    tier: "solid",
    icon: UserRoundSearch,
    chip: "bg-[var(--ds-info-solid-bg)] border-transparent",
    text: "text-[color:var(--ds-info-solid-fg)] font-semibold",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-info-solid-fg)]",
    soloTone: "text-[color:var(--ds-info-fg)]",
    dot: "bg-[var(--ds-info-solid-bg)]",
    dotBorder: "border-[color:var(--ds-info-solid-bg)]",
    meaning:
      "Waiting for your decision.",
  },
  failed: {
    label: DISPLAY_STATUS_LABELS.failed,
    tier: "solid",
    icon: TriangleAlert,
    chip: "bg-[var(--ds-status-failed-solid-bg)] border-transparent",
    text: "text-[color:var(--ds-status-failed-solid-fg)] font-semibold",
    iconTone: "text-[color:var(--ds-status-failed-solid-fg)]",
    soloTone: "text-[color:var(--ds-status-failed-fg)]",
    dot: "bg-[var(--ds-status-failed-mark)]",
    dotBorder: "border-[color:var(--ds-status-failed-mark)]",
    meaning: "Stopped on an error.",
  },
  parked: {
    label: DISPLAY_STATUS_LABELS.parked,
    tier: "dashed",
    icon: PauseCircle,
    chip:
      "bg-[var(--ds-status-parked-bg)] border-[color:var(--ds-status-parked-border)] ds-dashed",
    text: "text-[color:var(--ds-status-parked-fg)] font-medium",
    iconTone: "text-[color:var(--ds-status-parked-fg)]",
    soloTone: "text-[color:var(--ds-status-parked-fg)]",
    dot: "bg-[var(--ds-status-parked-mark)]",
    dotBorder: "border-[color:var(--ds-status-parked-mark)]",
    meaning:
      "Check whether the write landed.",
  },
  doneWarnings: {
    label: DISPLAY_STATUS_LABELS.doneWarnings,
    accessibleLabel: "Done with warnings",
    tier: "tinted",
    icon: CircleAlert,
    chip:
      "bg-[var(--ds-status-done-warnings-bg)] border-[color:var(--ds-status-done-warnings-border)]",
    text: "text-[color:var(--ds-fg-secondary)]",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-status-done-warnings-fg)]",
    soloTone: "text-[color:var(--ds-status-done-warnings-fg)]",
    dot: "bg-[var(--ds-status-done-warnings-mark)]",
    dotBorder: "border-[color:var(--ds-status-done-warnings-mark)]",
    meaning:
      "Finished with warnings to check.",
  },
  running: {
    label: DISPLAY_STATUS_LABELS.running,
    tier: "tinted",
    icon: Loader2,
    chip:
      "bg-[var(--ds-status-running-bg)] border-[color:var(--ds-status-running-border)]",
    text: "text-[color:var(--ds-status-running-fg)]",
    iconTone: "text-[color:var(--ds-status-running-fg)]",
    soloTone: "text-[color:var(--ds-status-running-fg)]",
    dot: "bg-[var(--ds-status-running-mark)]",
    dotBorder: "border-[color:var(--ds-status-running-mark)]",
    spin: true,
    meaning: "In progress.",
  },
  cancelling: {
    label: DISPLAY_STATUS_LABELS.cancelling,
    tier: "tinted",
    icon: CircleStop,
    chip: "bg-[var(--ds-status-running-bg)] border-[color:var(--ds-status-running-border)]",
    text: "text-[color:var(--ds-status-running-fg)]",
    iconTone: "text-[color:var(--ds-status-running-fg)]",
    soloTone: "text-[color:var(--ds-status-running-fg)]",
    dot: "bg-[var(--ds-status-running-mark)]",
    dotBorder: "border-[color:var(--ds-status-running-mark)]",
    meaning: "Cancelling.",
  },
  queued: {
    label: DISPLAY_STATUS_LABELS.queued,
    tier: "outline",
    icon: Clock,
    chip: "bg-transparent border-[color:var(--ds-status-queued-border)]",
    text: "text-[color:var(--ds-status-queued-fg)]",
    iconTone: "text-[color:var(--ds-status-queued-fg)]",
    soloTone: "text-[color:var(--ds-status-queued-fg)]",
    dot: "bg-[var(--ds-status-queued-mark)]",
    dotBorder: "border-[color:var(--ds-status-queued-mark)]",
    meaning: "Waiting to start.",
  },
  interrupted: {
    label: DISPLAY_STATUS_LABELS.interrupted,
    tier: "tinted",
    icon: Unplug,
    chip: "bg-[var(--ds-status-parked-bg)] border-[color:var(--ds-status-parked-border)]",
    text: "text-[color:var(--ds-status-parked-fg)] font-medium",
    iconTone: "text-[color:var(--ds-status-parked-fg)]",
    soloTone: "text-[color:var(--ds-status-parked-fg)]",
    dot: "bg-[var(--ds-status-parked-mark)]",
    dotBorder: "border-[color:var(--ds-status-parked-mark)]",
    meaning: "Stopped from outside Relay before it finished.",
  },
  cancelled: {
    label: DISPLAY_STATUS_LABELS.cancelled,
    tier: "tinted",
    icon: Ban,
    chip: "bg-[var(--ds-status-cancelled-bg)] border-[color:var(--ds-status-cancelled-border)]",
    text: "text-[color:var(--ds-status-cancelled-fg)]",
    iconTone: "text-[color:var(--ds-status-cancelled-fg)]",
    soloTone: "text-[color:var(--ds-status-cancelled-fg)]",
    dot: "bg-[var(--ds-status-cancelled-mark)]",
    dotBorder: "border-[color:var(--ds-status-cancelled-mark)]",
    meaning: "Stopped by you.",
  },
  verifiedDone: {
    label: DISPLAY_STATUS_LABELS.verifiedDone,
    tier: "solid",
    icon: CheckCircle2,
    chip: "bg-[var(--ds-status-verified-done-solid-bg)] border-transparent",
    text: "text-[color:var(--ds-status-verified-done-solid-fg)] font-semibold",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-status-verified-done-solid-fg)]",
    soloTone: "text-[color:var(--ds-status-verified-done-fg)]",
    dot: "bg-[var(--ds-status-verified-done-mark)]",
    dotBorder: "border-[color:var(--ds-status-verified-done-mark)]",
    meaning:
      "Finished and confirmed.",
  },
};

export const DS_STATUS_ORDER: DsStatus[] = [
  "waiting",
  "failed",
  "interrupted",
  "parked",
  "doneWarnings",
  "running",
  "cancelling",
  "queued",
  "cancelled",
  "verifiedDone",
];

export const DS_ATTENTION_STATUSES: DsStatus[] = ["waiting", "failed"];

export function dsStatusText(status: DsStatus, age?: string): string {
  const base = DS_STATUS[status].label;
  return age ? `${base} · ${age}` : base;
}

export function dsStatusAccessibleName(status: DsStatus, age?: string): string {
  const spec = DS_STATUS[status];
  const base = spec.accessibleLabel ?? spec.label;
  return age ? `${base} · ${age}` : base;
}

export type DsStatusPillSize = "sm" | "md";

const PILL_SIZE: Record<DsStatusPillSize, string> = {
  sm: "h-[var(--ds-h-xs)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)]",
  md: "h-[var(--ds-h-sm)] px-[var(--ds-space-base)] gap-[var(--ds-space-snug)]",
};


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
  const displayStatus = pause === "paused" ? "queued" : pause === "requested" ? "running" : status;
  const spec = pause === "paused" ? { ...DS_STATUS.queued, label: "Paused", icon: Pause, meaning: "Pause recorded. Resume to continue." }
    : pause === "requested" ? { ...DS_STATUS.running, label: "Pausing", meaning: "Pause requested." } : DS_STATUS[status];
  const Icon = spec.icon;
  const compactAttention = presentation === "queue" && (displayStatus === "waiting" || displayStatus === "failed");
  const chip = compactAttention
    ? status === "waiting"
      ? "bg-[var(--ds-queue-info-bg)] border-[color:var(--ds-queue-info-border)]"
      : "bg-[var(--ds-queue-danger-bg)] border-[color:var(--ds-queue-danger-border)]"
    : spec.chip;
  const text = compactAttention
    ? status === "waiting" ? "text-ui-info font-medium" : "text-ui-danger font-medium"
    : presentation === "queue" && displayStatus === "running" ? "text-ui-info" : spec.text;
  return (
    <ShadcnBadge
      title={meaning ?? spec.meaning}
      className={cn(
        "inline-flex w-fit shrink-0 items-center border",
        dsClip.token,
        dsRadius.sm,
        dsText.meta,
        dsText.flush,
        PILL_SIZE[size],
        chip,
        text,
        className,
      )}
    >
      {!hideIcon && (!spec.pillHideIcon || compactAttention) && (
        <Icon
          aria-hidden
          className={cn(
            dsIcon.sm,
            "shrink-0",
            presentation === "queue" && (compactAttention || displayStatus === "running") ? text : spec.iconTone,
            spec.spin && "animate-spin motion-reduce:animate-none",
          )}
        />
      )}
      <span className={cn(dsClip.text, label === undefined && spec.labelDecoration)}>
        {label ?? spec.label}
      </span>
      {}
      {age &&
        status !== "verifiedDone" &&
        status !== "doneWarnings" &&
        status !== "waiting" &&
        status !== "parked" && (
        <span className={cn(dsText.nums, "shrink-0 opacity-80")} aria-label={`for ${age}`}>
          · {age}
        </span>
      )}
    </ShadcnBadge>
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
      title={spec.label}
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
