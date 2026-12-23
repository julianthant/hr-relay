import { useState } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../ds/primitives/dropdown-menu.js";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../../ds/primitives/dropdown-menu-selection.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsClip, dsFocus, dsIcon, dsMotion, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueMemberSelection } from "../../../models/dashboard/projection.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf, statusText, type ProposedStatus } from "../shared/status/status-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import { type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import type { linkedRunPresentation } from "./queue-row-model.js";

const linkChip = cn(
  "inline-flex cursor-pointer items-center border",
  dsClip.token,
  "h-[var(--ds-h-xs)] gap-[var(--ds-space-snug)] px-[var(--ds-space-base)]",
  dsRadius.sm,
  dsText.meta,
  dsText.flush,
  dsFocus,
  dsMotion.fast,
  "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
);

const textLink = cn(
  dsText.meta,
  dsFocus,
  "relative inline-flex min-w-0 max-w-full cursor-pointer items-center gap-[var(--ds-space-tight)] rounded-sm",
  "text-[color:var(--ds-fg-secondary)] hover:text-[color:var(--ds-fg)]",
);

function PanelRedirectChip({
  label,
  status,
  title,
  name,
  quiet = false,
  onOpen,
}: {
  label: string;
  status: ProposedStatus;
  title?: string | undefined;
  name?: string | undefined;
  quiet?: boolean;
  onOpen: () => void;
}) {
  return (
    <Tooltip content={title ?? name} whenCut={title === undefined} variant="wrap">
      <BareButton
        type="button"
        data-demo-row-link
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        aria-label={name ?? title}
        className={quiet ? textLink : cn(linkChip, "min-w-max flex-1 justify-start")}
      >
        <span className={quiet ? "truncate" : "whitespace-nowrap"}>
          {label} · {statusText(status).toLowerCase()}
        </span>
        <ArrowUpRight aria-hidden className="size-3 shrink-0" />
      </BareButton>
    </Tooltip>
  );
}

export function ParentBackChip({
  parent,
  onOpen,
}: {
  parent: NonNullable<QueueSurfaceWire["parent"]>;
  onOpen: () => void;
}) {
  return (
    <PanelRedirectChip
      label={parent.label}
      status={dsStatusOf(parent.status)}
      quiet
      title={`${parent.label} · ${parent.title} — the run that delegated this one`}
      onOpen={onOpen}
    />
  );
}

export function OpenRunChip({ title, onOpen }: { title: string; onOpen: () => void }) {
  return <Tooltip content={`Open ${title}`} whenCut variant="wrap"><BareButton type="button" onClick={event => {
    event.stopPropagation();
    onOpen();
  }} className={textLink}>
    <span className="truncate">{title}</span>
    <ArrowUpRight aria-hidden className={dsIcon.sm} />
  </BareButton></Tooltip>;
}

export function LinkedRunChip({ view, quiet, onOpen }: { view: ReturnType<typeof linkedRunPresentation>; quiet?: boolean; onOpen: () => void }) {
  const name = `${view.link.label} · ${statusText(view.status).toLowerCase()}`;
  return <PanelRedirectChip label={view.link.label} status={view.status} title={view.title} name={name} quiet={quiet} onOpen={onOpen} />;
}

export function QueueAttemptSelector({ title, surface, item, selectedRunId, onSelect }: {
  title: string;
  surface: QueueSurfaceWire;
  item?: QueueItemGroup;
  selectedRunId?: string;
  selectedMember?: QueueMemberSelection;
  onSelect: (runId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const group = item ?? groupQueueAttempts([surface])[0];
  const attempts = group.attempts;
  const dayNumber = (runId: string): number => {
    const number = group.dayNumberByRunId.get(runId);
    if (number === undefined) throw new Error(`queue run has no day number: ${runId}`);
    return number;
  };
  const attemptLabel = `Attempt ${dayNumber(surface.runId)}`;
  if (attempts.length < 2) {
    return <Tooltip content={attemptLabel}>
      <span className="inline-flex h-6 shrink-0 items-center px-1.5 text-caption text-ui-muted">#{dayNumber(surface.runId)}</span>
    </Tooltip>;
  }
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <Tooltip content={attemptLabel}><DropdownMenuTrigger asChild><BareButton type="button" aria-label={`Attempts for ${title}`} onClick={event => event.stopPropagation()}
      className={cn("inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-caption text-ui-muted hover:bg-ui-hover hover:text-ui-primary", dsFocus)}>
      #{dayNumber(surface.runId)}<ChevronDown aria-hidden className="size-3" />
    </BareButton></DropdownMenuTrigger></Tooltip>
    <DropdownMenuContent side="bottom" align="start" aria-label={`Attempts for ${title}`} className="w-56 max-w-[calc(100vw-16px)]" onClick={event => event.stopPropagation()}>
      <DropdownMenuRadioGroup value={selectedRunId ?? String(surface.runId)} onValueChange={id => { onSelect(id); setOpen(false); }}>
        {[...attempts].reverse().map(attempt => <DropdownMenuRadioItem key={attempt.runId} value={String(attempt.runId)}>
          <span className="text-caption tabular-nums text-ui-muted">#{dayNumber(attempt.runId)}</span>
          {attempt.workflowUnavailable === true && <span className="truncate">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
          <StatusBadge status={dsStatusOf(attempt.status)} presentation="queue" />
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

