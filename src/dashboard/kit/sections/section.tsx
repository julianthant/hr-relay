import { type ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { SectionLabel } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";

export function Section({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="flex scroll-mt-[var(--ds-h-topbar)] flex-col gap-[var(--ds-space-cozy)]"
    >
      <div className="flex flex-col gap-[var(--ds-space-hair)] border-b border-[color:var(--ds-border-subtle)] pb-[var(--ds-space-base)]">
        <h2 className={cn(dsText.section, "font-semibold")}>{title}</h2>
        <p className={cn(dsText.body, "max-w-[110ch] text-[color:var(--ds-fg-muted)]")}>{note}</p>
      </div>
      {children}
    </section>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-[var(--ds-space-cozy)] py-[var(--ds-space-snug)]">
      <SectionLabel className="w-[130px] shrink-0">{label}</SectionLabel>
      <div className="flex flex-wrap items-center gap-[var(--ds-space-base)]">{children}</div>
    </div>
  );
}
