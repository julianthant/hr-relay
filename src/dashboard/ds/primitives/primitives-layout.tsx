import { type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { usePageRow } from "./page-row-model.js";
import { PageRowParts } from "./page-row.js";
import { dsBorder, dsRadius, dsSize, dsSurface, dsText } from "../theme/tokens.js";

export function ActionBar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex shrink-0 flex-col overflow-hidden border", dsRadius.lg, dsBorder.base, dsSurface.card, className)}>{children}</div>;
}

export function ActionBarRow({ children, label, className }: { children: ReactNode; label?: string; className?: string }) {
  return <div role={label ? "group" : undefined} aria-label={label} className={cn("flex min-w-0 items-center", dsSize.hBar, "gap-[var(--ds-space-snug)] px-[var(--ds-space-cozy)]", className)}>{children}</div>;
}

export function DsBodyScope({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & { children: ReactNode }) {
  return (
    <div className={cn("ds-body-scope", className)} {...props}>
      {children}
    </div>
  );
}

export function PageTop({ children }: { children: ReactNode }) {
  return <div className="ds-page-top">{children}</div>;
}

export function PageHeading({
  title,
  description,
  actions,
  actionAlignment = "title",
  as: Heading = "h1",
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  actionAlignment?: "content" | "title";
  as?: "h1" | "h2";
  className?: string;
}) {
  const heading = <Heading className={cn("ds-page-heading-title", dsText.pageTitle, "text-[color:var(--ds-fg)]")}>{title}</Heading>;
  const row = usePageRow();
  if (row) return <>
    <PageRowParts row={row} title={heading} actions={actions} />
    {description && <header className={cn("ds-page-heading", className)}><p className={cn("ds-page-heading-description", dsText.meta)}>{description}</p></header>}
  </>;
  return (
    <header className={cn("ds-page-heading", actionAlignment === "title" && "ds-page-heading--title-actions", className)}>
      <div className="ds-page-heading-copy min-w-0">
        {heading}
        {description && (
          <p className={cn("ds-page-heading-description", dsText.meta)}>{description}</p>
        )}
      </div>
      {actions && <div className="ds-page-heading-actions flex shrink-0 items-center gap-[var(--ds-space-snug)]">{actions}</div>}
    </header>
  );
}

export function TableList({ search, controls, summary, summaryPosition, children }: {
  search: ReactNode; controls?: ReactNode; summary?: ReactNode; summaryPosition?: "end" | "near-search"; children: ReactNode;
}) {
  return <div className="ds-table-list">
    <TableToolbar search={search} controls={controls} summary={summary} summaryPosition={summaryPosition} />
    <div className="ds-table-list-frame">{children}</div>
  </div>;
}

export function TableToolbar({ search, controls, summary, summaryPosition = "end" }: {
  search: ReactNode; controls?: ReactNode; summary?: ReactNode; summaryPosition?: "end" | "near-search";
}) {
  const count = summary && <span className={cn("ds-table-toolbar-summary", summaryPosition === "near-search" && "ds-table-toolbar-summary--near-search")}>{summary}</span>;
  return <div className="ds-table-toolbar">
    <div className="ds-table-toolbar-search">{search}</div>
    {summaryPosition === "near-search" && count}
    {controls && <div className="ds-table-toolbar-controls">{controls}</div>}
    {summaryPosition === "end" && count}
  </div>;
}

export function FormGroup({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-label={label} className={cn("ds-form-group", className)}>
      {children}
    </div>
  );
}

export function BodySection({
  title,
  description,
  as: Heading = "h2",
  className,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  as?: "h2" | "h3";
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn("ds-body-section", className)}>
      <Heading className="ds-body-section-heading">{title}</Heading>
      {description && <p className="ds-body-section-description">{description}</p>}
      {children}
    </section>
  );
}

export function ResultRow({
  label,
  description,
  value,
  evidence,
  controlWidth = "standard",
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  value: ReactNode;
  evidence?: ReactNode;
  controlWidth?: "standard" | "wide";
  className?: string;
}) {
  return (
    <div data-control-width={controlWidth} className={cn("ds-body-row ds-result-row", className)}>
      <div className="ds-result-row-copy min-w-0">
        <div className="ds-field-label">{label}</div>
        {description && <p className="ds-field-description">{description}</p>}
      </div>
      <div className="ds-result-row-side">
        <div className="ds-result-row-value">{value}</div>
        {evidence && <div className="ds-result-row-evidence">{evidence}</div>}
      </div>
    </div>
  );
}
export function SectionLabel({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn(dsText.caps, "text-[color:var(--ds-fg-muted)]", className)}>{children}</div>
  );
}

export function PageHeader({
  title,
  icon,
  badge,
  back,
  actions,
  className,
}: {
  title: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  back?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "mx-[var(--ds-shell-inset)] mt-[var(--ds-shell-inset)] flex min-h-[calc(var(--ds-h-bar)+var(--ds-space-hair))] shrink-0 flex-wrap items-center gap-[var(--ds-space-base)]",
        "rounded-[var(--ds-radius-lg)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
        "px-[var(--ds-space-cozy)] py-[var(--ds-space-hair)]",
        className,
      )}
    >
      {back}
      <span className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        {icon && <span className="shrink-0 text-[color:var(--ds-fg-muted)]">{icon}</span>}
        <span className={cn(dsText.ui, dsText.flush, "truncate font-semibold text-[color:var(--ds-fg)]")}>{title}</span>
        {badge}
      </span>
      {actions && <span className="ml-auto flex shrink-0 items-center gap-[var(--ds-space-tight)]">{actions}</span>}
    </header>
  );
}
