import { useRef, type ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { ShadcnTabs, ShadcnTabsContent, ShadcnTabsList, ShadcnTabsTrigger } from "./shadcn-tabs.js";
import { useTabIndicator } from "./tab-indicator-model.js";
import { dsFocus, dsMotion, dsText } from "../theme/tokens.js";

export function Tabs({
  value,
  onValueChange,
  className,
  children,
}: {
  value: string;
  onValueChange: (v: string) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ShadcnTabs
      activationMode="manual"
      value={value}
      onValueChange={onValueChange}
      className={cn("flex min-h-0 min-w-0 flex-col", className)}
    >
      {children}
    </ShadcnTabs>
  );
}

export function TabList({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  useTabIndicator(list, indicator);
  return (
    <ShadcnTabsList
      ref={list}
      aria-label={label}
      onKeyDownCapture={() => { if (list.current) list.current.dataset.indicatorMotion = "instant"; }}
      onPointerDownCapture={() => { if (list.current) delete list.current.dataset.indicatorMotion; }}
      className={cn(
        "ds-tab-list relative flex shrink-0 items-center gap-[var(--ds-space-tight)] border-b",
        "border-[color:var(--ds-border)]",
        className,
      )}
    >
      {children}
      <span ref={indicator} aria-hidden="true" className="ds-tab-indicator" />
    </ShadcnTabsList>
  );
}

export function Tab({
  value,
  count,
  icon,
  disabled,
  className,
  children,
}: {
  value: string;
  count?: number;
  icon?: ReactNode;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ShadcnTabsTrigger
      value={value}
      disabled={disabled}
      className={cn(
        "relative inline-flex w-auto flex-none cursor-pointer items-center gap-[var(--ds-space-snug)]",
        "h-[var(--ds-h-bar)] px-[var(--ds-space-base)]",
        dsText.ui,
        dsText.flush,
        dsFocus,
        dsMotion.fast,
        "active:translate-y-px",
        "border-b-2 border-transparent -mb-px",
        "text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
        "data-[state=active]:font-semibold data-[state=active]:text-[color:var(--ds-fg)]",
        "disabled:cursor-not-allowed disabled:opacity-45",
        className,
      )}
    >
      {icon}
      {children}
      {typeof count === "number" && count > 0 && (
        <span className={cn(dsText.nums, dsText.micro, "text-[color:var(--ds-fg-muted)]")}>{count}</span>
      )}
    </ShadcnTabsTrigger>
  );
}

export function TabPanel({
  value,
  className,
  children,
}: {
  value: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ShadcnTabsContent
      value={value}
      className={cn("min-h-0 flex-1 overflow-y-auto", dsFocus, className)}
    >
      {children}
    </ShadcnTabsContent>
  );
}
