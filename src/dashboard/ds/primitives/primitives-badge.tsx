import { type HTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/class-names.js";
import { Tooltip, TooltipProvider } from "./primitives-popover.js";
import { ShadcnBadge } from "./shadcn-badge.js";
import { dsClip, dsFocus, dsRadius, dsText } from "../theme/tokens.js";

const badgeVariants = cva(
  cn(
    "inline-flex w-fit shrink-0 items-center border text-ellipsis",
    dsClip.token,
    dsRadius.sm,
    dsText.micro,
    dsText.flush,
    "h-[var(--ds-h-xs)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)] font-medium",
  ),
  {
    variants: {
      tone: {
        neutral:
          "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg)]",
        info: "bg-[var(--ds-info-bg)] border-[color:var(--ds-info-border)] text-[color:var(--ds-info-fg)]",
        success:
          "bg-[var(--ds-success-bg)] border-[color:var(--ds-success-border)] text-[color:var(--ds-success-fg)]",
        warning:
          "bg-[var(--ds-status-waiting-bg)] border-[color:var(--ds-status-waiting-border)] text-[color:var(--ds-status-waiting-fg)]",
        danger:
          "bg-[var(--ds-danger-quiet)] border-[color:var(--ds-danger-border)] text-[color:var(--ds-danger)]",
        attention:
          "bg-[var(--ds-status-waiting-solid-bg)] border-transparent text-[color:var(--ds-status-waiting-solid-fg)] font-semibold",
        infoOutline:
          "bg-transparent border-[color:var(--ds-info-border)] text-[color:var(--ds-info-fg)]",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export interface DsBadgeProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "color">,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, children, ...props }: DsBadgeProps) {
  return <ShadcnBadge className={cn(badgeVariants({ tone }), className)} {...props}>{children}</ShadcnBadge>;
}

export function ReadOnlyTag() {
  return <TooltipProvider delayDuration={200}><Tooltip side="bottom" content="Sample dashboard">
    <span tabIndex={0} role="group" aria-label="Read-only" className={cn("inline-flex shrink-0", dsRadius.sm, dsFocus)}><Badge data-read-only-tag>Read-only</Badge></span>
  </Tooltip></TooltipProvider>;
}

export function CountBadge({
  value,
  tone = "neutral",
  max = 999,
  zeroStyle = "dim",
  className,
  ...props
}: Omit<DsBadgeProps, "children"> & {
  value: number;
  max?: number;
  zeroStyle?: "dim" | "hide";
}) {
  if (value === 0 && zeroStyle === "hide") return null;
  return (
    <Badge
      tone={tone}
      className={cn(
        dsText.nums,
        "justify-center px-[var(--ds-space-tight)] tabular-nums",
        value === 0 && "opacity-40",
        className,
      )}
      {...props}
    >
      {value > max ? `${max}+` : value}
    </Badge>
  );
}
