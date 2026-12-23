import { EmptyState as HeroEmptyState } from "@heroui/react";
import type { ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { dsRadius, dsText } from "../theme/tokens.js";

export function MetaLine({
  items,
  tone = "muted",
  className,
}: {
  items: ReactNode[];
  tone?: "muted" | "faint";
  className?: string;
}) {
  const shown = items.filter((item) => item !== null && item !== undefined && item !== false);
  if (shown.length === 0) return null;
  return (
    <span
      className={cn(
        dsText.meta,
        dsText.nums,
        tone === "faint" ? "text-[color:var(--ds-fg-faint)]" : "text-[color:var(--ds-fg-muted)]",
        className,
      )}
    >
      {shown.map((item, index) => (
        <span key={index}>
          {index > 0 && <span aria-hidden> · </span>}
          {item}
        </span>
      ))}
    </span>
  );
}

export function ChipRow({
  children,
  cell,
  className,
}: {
  children: ReactNode;
  cell?: string;
  className?: string;
}) {
  return (
    <div
      className={cn("grid min-w-0 items-center gap-[var(--ds-space-tight)]", className)}
      style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${cell ?? "var(--ds-w-chip-cell)"}, 1fr))` }}
    >
      {children}
    </div>
  );
}

export function BulletList({
  items,
  tone = "secondary",
  className,
}: {
  items: ReactNode[];
  tone?: "secondary" | "muted";
  className?: string;
}) {
  if (items.length === 0) return null;
  return (
    <ul className={cn("flex min-w-0 flex-col gap-[var(--ds-space-hair)]", className)}>
      {items.map((item, index) => (
        <li
          key={index}
          className={cn(
            dsText.body,
            "flex min-w-0 gap-[var(--ds-space-snug)]",
            tone === "muted"
              ? "text-[color:var(--ds-fg-muted)]"
              : "text-[color:var(--ds-fg-secondary)]",
          )}
        >
          <span aria-hidden className="select-none text-[color:var(--ds-fg-faint)]">
            ·
          </span>
          <span className="min-w-0 flex-1">{item}</span>
        </li>
      ))}
    </ul>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <HeroEmptyState
      className={cn(
        "flex flex-col items-center justify-center gap-[var(--ds-space-base)] p-[var(--ds-space-section)] text-center",
        "[&>svg]:size-6 [&>svg]:shrink-0 [&>svg]:text-[color:var(--ds-fg-faint)]",
        className,
      )}
    >
      {icon}
      <span className={cn(dsText.ui, "font-medium text-[color:var(--ds-fg-secondary)]")}>{title}</span>
      {description && (
        <span className={cn(dsText.body, "max-w-[46ch] text-[color:var(--ds-fg-muted)]")}>
          {description}
        </span>
      )}
      {action && <span className="mt-[var(--ds-space-tight)]">{action}</span>}
    </HeroEmptyState>
  );
}

export function CompareGrid({
  rows,
  min = "15rem",
  className,
  children,
}: {
  rows: number;
  min?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("grid gap-[var(--ds-space-snug)]", className)}
      style={{
        gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${min}), 1fr))`,
        gridAutoRows: "auto",
        gridTemplateRows: `repeat(${rows}, auto)`,
      }}
    >
      {children}
    </div>
  );
}

export function CompareCard({
  rows,
  className,
  children,
}: {
  rows: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid min-w-0 border p-[var(--ds-space-base)]",
        "gap-y-[var(--ds-space-hair)]",
        dsRadius.md,
        "border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
        className,
      )}
      style={{ gridRow: `span ${rows}`, gridTemplateRows: "subgrid" }}
    >
      {children}
    </div>
  );
}
