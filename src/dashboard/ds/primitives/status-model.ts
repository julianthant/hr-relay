import type { ComponentType, SVGProps } from "react";
import { Ban, CheckCircle2, CircleAlert, CircleStop, Clock, Loader2, PauseCircle, Unplug, TriangleAlert, UserRoundSearch } from "lucide-react";
import { DISPLAY_STATUS_LABELS, type queueDisplayOf } from "../../../models/dashboard/status-vocabulary.js";

export type DsStatus = ReturnType<typeof queueDisplayOf>;

type DsStatusTier = "solid" | "tinted" | "ghost";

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
    text: "text-[color:var(--ds-info-solid-fg)] font-medium",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-info-solid-fg)]",
    soloTone: "text-[color:var(--ds-info-fg)]",
    dot: "bg-[var(--ds-info-fg)]",
    dotBorder: "border-[color:var(--ds-info-fg)]",
    meaning: "Waiting for your decision.",
  },
  failed: {
    label: DISPLAY_STATUS_LABELS.failed,
    tier: "solid",
    icon: TriangleAlert,
    chip: "bg-[var(--ds-status-failed-solid-bg)] border-transparent",
    text: "text-[color:var(--ds-status-failed-solid-fg)] font-medium",
    iconTone: "text-[color:var(--ds-status-failed-solid-fg)]",
    soloTone: "text-[color:var(--ds-status-failed-fg)]",
    dot: "bg-[var(--ds-status-failed-mark)]",
    dotBorder: "border-[color:var(--ds-status-failed-mark)]",
    meaning: "Stopped on an error.",
  },
  parked: {
    label: DISPLAY_STATUS_LABELS.parked,
    tier: "tinted",
    icon: PauseCircle,
    chip: "bg-[var(--ds-status-parked-bg)] border-[color:var(--ds-status-parked-border)]",
    text: "text-[color:var(--ds-status-parked-fg)] font-medium",
    iconTone: "text-[color:var(--ds-status-parked-fg)]",
    soloTone: "text-[color:var(--ds-status-parked-fg)]",
    dot: "bg-[var(--ds-status-parked-mark)]",
    dotBorder: "border-[color:var(--ds-status-parked-mark)]",
    meaning: "Check whether the write landed.",
  },
  doneWarnings: {
    label: DISPLAY_STATUS_LABELS.doneWarnings,
    accessibleLabel: "Done with warnings",
    tier: "tinted",
    icon: CircleAlert,
    chip: "bg-[var(--ds-status-done-warnings-bg)] border-[color:var(--ds-status-done-warnings-border)]",
    text: "text-[color:var(--ds-fg-secondary)]",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-status-done-warnings-fg)]",
    soloTone: "text-[color:var(--ds-status-done-warnings-fg)]",
    dot: "bg-[var(--ds-status-done-warnings-mark)]",
    dotBorder: "border-[color:var(--ds-status-done-warnings-mark)]",
    meaning: "Finished with warnings to check.",
  },
  running: {
    label: DISPLAY_STATUS_LABELS.running,
    tier: "tinted",
    icon: Loader2,
    chip: "bg-[var(--ds-status-running-bg)] border-[color:var(--ds-status-running-border)]",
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
    tier: "tinted",
    icon: Clock,
    chip: "bg-[var(--ds-status-cancelled-bg)] border-[color:var(--ds-status-queued-border)]",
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
    text: "text-[color:var(--ds-status-verified-done-solid-fg)] font-medium",
    pillHideIcon: true,
    iconTone: "text-[color:var(--ds-status-verified-done-solid-fg)]",
    soloTone: "text-[color:var(--ds-status-verified-done-fg)]",
    dot: "bg-[var(--ds-status-verified-done-mark)]",
    dotBorder: "border-[color:var(--ds-status-verified-done-mark)]",
    meaning: "Finished and confirmed.",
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

export function dsStatusText(status: DsStatus, age?: string): string {
  const base = DS_STATUS[status].label;
  return age ? `${base} · ${age}` : base;
}

export function dsStatusAccessibleName(status: DsStatus, age?: string): string {
  const spec = DS_STATUS[status];
  const base = spec.accessibleLabel ?? spec.label;
  return age ? `${base} · ${age}` : base;
}

const EXPLAINED_STATUSES: readonly DsStatus[] = ["doneWarnings", "parked", "interrupted", "cancelled"];

export function statusExplanation(status: DsStatus): string | undefined {
  return EXPLAINED_STATUSES.includes(status) ? DS_STATUS[status].meaning : undefined;
}
