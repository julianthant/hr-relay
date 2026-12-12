import { ProgressBar as HeroProgressBar } from "@heroui/react";
import { cn } from "../../lib/class-names.js";
import { dsRadius, dsText } from "../theme/tokens.js";

export function ProgressBar({
  value,
  max = 100,
  label,
  tone = "accent",
  showValue,
  className,
}: {
  value?: number;
  max?: number;
  label: string;
  tone?: "accent" | "success" | "warning" | "danger";
  showValue?: boolean;
  className?: string;
}) {
  const indeterminate = typeof value !== "number";
  const pct = indeterminate ? 0 : Math.max(0, Math.min(100, (value / max) * 100));
  const fill =
    tone === "success"
      ? "bg-[var(--ds-success-fg)]"
      : tone === "warning"
        ? "bg-[var(--ds-status-waiting-mark)]"
        : tone === "danger"
          ? "bg-[var(--ds-danger-solid)]"
          : "bg-[var(--ds-accent)]";

  return (
    <HeroProgressBar
      value={value}
      maxValue={max}
      isIndeterminate={indeterminate}
      aria-label={label}
      className={cn("flex min-w-0 items-center gap-[var(--ds-space-base)]", className)}
    >
      <HeroProgressBar.Track
        className={cn("h-1 min-w-0 flex-1 overflow-hidden bg-[var(--ds-surface-3)]", dsRadius.pill)}
      >
        <HeroProgressBar.Fill
          className={cn(
            "h-full",
            fill,
            dsRadius.pill,
            indeterminate
              ? "w-1/3 animate-pulse motion-reduce:animate-none"
              : "transition-[width] duration-[var(--ds-dur-3)] ease-[var(--ds-ease-standard)]",
          )}
          style={indeterminate ? undefined : { width: `${pct}%` }}
        />
      </HeroProgressBar.Track>
      {showValue && !indeterminate && (
        <span className={cn(dsText.meta, dsText.nums, "shrink-0 text-[color:var(--ds-fg-muted)]")}>
          {Math.round(pct)}%
        </span>
      )}
    </HeroProgressBar>
  );
}
