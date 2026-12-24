import type { ReactNode } from "react";
import { DsBodyScope } from "./primitives-layout.js";
import { Tooltip } from "./primitives-core.js";
import { Switch } from "./primitives-toggles.js";
import { Skeleton } from "./primitives-atoms.js";
import { cn } from "../../lib/class-names.js";

const TITLE = "text-[length:var(--ds-row-title)] font-normal leading-[var(--ds-row-title-lh)] text-[color:var(--ds-fg)]";
const NOTE = "mt-[var(--ds-row-gap)] truncate text-[length:var(--ds-row-desc)] font-normal leading-[var(--ds-row-desc-lh)] text-[color:var(--ds-fg-secondary)]";

const NOTE_WRAP = "mt-[var(--ds-row-gap)] text-[length:var(--ds-row-desc)] font-normal leading-[var(--ds-row-desc-lh)] text-[color:var(--ds-fg-secondary)]";

export function RunHeading({ title, optional, description, aside }: { title: string; optional?: boolean; description?: ReactNode; aside?: ReactNode }) {
  return <div className="flex flex-col gap-0.5">
    <div className="flex items-baseline justify-between gap-3">
      <div className="flex items-baseline gap-2">
        <h4 className="m-0 text-[14px] font-medium leading-5 text-[color:var(--ds-fg)]">{title}</h4>
        {optional && <span className="text-[12px] text-ui-muted">Optional</span>}
      </div>
      {aside && <span className="text-[13px] text-ui-muted">{aside}</span>}
    </div>
    {description && <p className="m-0 text-[12px] leading-4 text-[color:var(--ds-fg-muted)]">{description}</p>}
  </div>;
}

export function RunList({ title, optional, label, description, aside, fullLines, children }: {
  title?: string; optional?: boolean; label?: string; description?: ReactNode; aside?: ReactNode; fullLines?: boolean; children?: ReactNode;
}) {
  return <DsBodyScope role="region" aria-label={label ?? title} className="flex min-w-0 flex-col gap-3" style={{ background: "transparent" }}>
    {title && <RunHeading title={title} optional={optional} description={description} aside={aside} />}
    {children && <div className={cn("overflow-hidden rounded-[var(--ds-row-radius)] border border-ui-stroke bg-ui-table", fullLines ? "[--ds-row-h-1:40px] [&_.ds-run-row]:px-[var(--ds-row-pad-x)]" : "px-[var(--ds-row-pad-x)]")}>{children}</div>}
  </DsBodyScope>;
}

export function RunSection({ title, optional, description, children }: { title: string; optional?: boolean; description?: ReactNode; children: ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-3"><RunHeading title={title} optional={optional} description={description} />{children}</section>;
}

export function RunListRow({ title, description, wrapNote, check, locked, lead, dimmed, below, children }: {
  title: ReactNode; description?: ReactNode; wrapNote?: boolean;
  check?: { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean };
  locked?: boolean; lead?: ReactNode; dimmed?: boolean; below?: ReactNode; children?: ReactNode;
}) {
  const name = typeof title === "string" ? title : "Include";
  const toggle = check
    ? <Switch hideLabel label={`Include ${name}`} checked={check.checked} disabled={check.disabled} onCheckedChange={check.onChange} className="!min-h-0 !w-auto !py-0" />
    : locked
      ? <Switch hideLabel label={`${name} (required)`} checked disabled locked onCheckedChange={() => undefined} className="!min-h-0 !w-auto !py-0" />
      : null;
  return <div className={cn("ds-run-row flex flex-col justify-center gap-2 border-b border-ui-stroke last:border-b-0", description ? "min-h-[var(--ds-row-h-2)] py-[var(--ds-row-pad-y)]" : "min-h-[var(--ds-row-h-1)] py-[var(--ds-row-pad-y-1)]", dimmed && "opacity-50")}>
    <div className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-base)]">
        {lead}
        <div className="min-w-0"><div className={TITLE}>{title}</div>
          {description && <Tooltip content={typeof description === "string" ? description : undefined} whenCut variant="wrap"><div className={wrapNote ? NOTE_WRAP : NOTE}>{description}</div></Tooltip>}</div>
      </div>
      {(children || toggle) && <div className="flex shrink-0 items-center gap-3">{children}{toggle}</div>}
    </div>
    {below}
  </div>;
}

export function RunListSkeleton({ rows }: { rows: number }) {
  return <div aria-hidden>{Array.from({ length: rows }, (_, index) => <RunListRow key={index}
    title={<div className="flex h-[var(--ds-row-title-lh)] items-center"><Skeleton className="w-40" /></div>}
    description={<div className="flex h-[var(--ds-row-desc-lh)] items-center"><Skeleton className="w-64 max-w-full" /></div>} />)}</div>;
}
