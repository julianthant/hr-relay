import { type ReactNode } from "react";
import { Kbd as HeroKbd, Separator as HeroSeparator, Spinner as HeroSpinner } from "@heroui/react";
import { Root as RadixVisuallyHidden } from "@radix-ui/react-visually-hidden";
import { cn } from "../../lib/class-names.js";
import { useSkeletonWait } from "./skeleton-wait-model.js";
import { dsIcon, dsRadius, dsText } from "../theme/tokens.js";

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <HeroKbd
      className={cn(
        "inline-flex items-center justify-center border",
        "h-[var(--ds-h-xs)] min-w-[var(--ds-h-xs)] px-[var(--ds-space-tight)]",
        dsRadius.xs,
        dsText.micro,
        "border-[color:var(--ds-border)] bg-[var(--ds-surface-2)] font-mono text-[color:var(--ds-fg-muted)]",
        className,
      )}
    >
      {children}
    </HeroKbd>
  );
}

export function Spinner({ className, label = "Loading" }: { className?: string; label?: string }) {
  return (
    <HeroSpinner
      role="status"
      aria-hidden={false}
      aria-label={label}
      className={cn(dsIcon.md, "text-[color:var(--ds-fg-muted)]", className)}
    />
  );
}

export function DelayedSpinner({ label = "Refreshing" }: { label?: string }) {
  const waiting = useSkeletonWait();
  return <span className={waiting ? "invisible" : undefined}><Spinner label={label} /></span>;
}

export function Skeleton({ className }: { className?: string }) {
  const waiting = useSkeletonWait();
  return (
    <span
      data-slot="skeleton"
      aria-hidden
      className={cn(
        "block animate-pulse motion-reduce:animate-none bg-[var(--ds-surface-3)]",
        waiting && "invisible",
        dsRadius.sm,
        "h-3 w-full",
        className,
      )}
    />
  );
}

export function Separator({
  orientation = "horizontal",
  className,
}: {
  orientation?: "horizontal" | "vertical";
  className?: string;
}) {
  return (
    <HeroSeparator
      orientation={orientation}
      className={cn(
        "block shrink-0 bg-[var(--ds-border)]",
        orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
        className,
      )}
    />
  );
}

export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <RadixVisuallyHidden>{children}</RadixVisuallyHidden>;
}
