import { ShieldCheck } from "lucide-react";
import { cn } from "../lib/class-names.js";
import {
  Badge,
  ToastProvider,
  TooltipProvider,
} from "../ds/ui.js";
import { dsFocus, dsFg, dsMotion, dsText } from "../ds/theme/tokens.js";
import { StatusSection } from "./sections/status.js";
import { ActionsSection } from "./sections/actions.js";
import { DisplaySection } from "./sections/display.js";
import { ContainersSection } from "./sections/containers.js";
import { FormsSection } from "./sections/forms.js";
import { OverlaysSection } from "./sections/overlays.js";
import { TablesSection } from "./sections/tables.js";
import { FoundationsSection } from "./sections/foundations.js";

const KIT_SECTIONS = [
  "Status",
  "Actions",
  "Display",
  "Containers",
  "Tables",
  "Forms",
  "Overlays",
  "Foundations",
] as const;

export function KitPage() {
  return (
    <TooltipProvider delayDuration={250}>
      <ToastProvider>
        <div className={cn("flex min-h-screen flex-col bg-[var(--ds-surface-page)]", dsFg.base)}>
          <KitHeader />
          <main className="mx-auto flex w-full max-w-[1180px] flex-col gap-[var(--ds-space-page)] px-[var(--ds-space-section)] py-[var(--ds-space-section)]">
            <StatusSection />
            <ActionsSection />
            <DisplaySection />
            <ContainersSection />
            <TablesSection />
            <FormsSection />
            <OverlaysSection />
            <FoundationsSection />
          </main>
        </div>
      </ToastProvider>
    </TooltipProvider>
  );
}

function KitHeader() {
  return (
    <header className="sticky top-0 z-10 flex h-[var(--ds-h-topbar)] shrink-0 items-center gap-[var(--ds-space-cozy)] border-b border-[color:var(--ds-border)] bg-[var(--ds-surface-1)] px-[var(--ds-space-cozy)]">
      <span className="flex items-center gap-[var(--ds-space-base)]">
        <span className="flex size-6 items-center justify-center rounded-[var(--ds-radius-md)] bg-[var(--ds-accent-quiet)]">
          <ShieldCheck aria-hidden className="size-3.5 text-[color:var(--ds-accent-mark)]" />
        </span>
        <h1 className={cn(dsText.ui, "font-semibold")}>Rebuild demo — design system</h1>
      </span>
      <Badge tone="info">dev only · specimen page</Badge>
      <nav aria-label="Sections" className="ml-auto flex items-center gap-[var(--ds-space-tight)]">
        {KIT_SECTIONS.map((section) => (
          <a
            key={section}
            href={`#${section.toLowerCase()}`}
            className={cn(
              dsText.meta,
              dsFocus,
              dsMotion.base,
              "rounded-[var(--ds-radius-sm)] px-[var(--ds-space-snug)] py-[var(--ds-space-hair)]",
              "text-[color:var(--ds-fg-muted)] hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
            )}
          >
            {section}
          </a>
        ))}
      </nav>
    </header>
  );
}
