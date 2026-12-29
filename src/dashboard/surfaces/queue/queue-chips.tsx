import { useState, type ComponentProps } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../ds/primitives/dropdown-menu.js";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../../ds/primitives/dropdown-menu-selection.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsMotion, dsSize, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueMemberSelection } from "../../../models/dashboard/projection.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf, PROPOSED_STATUS } from "../shared/status/status-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import { type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueReview } from "./queue-review-model.js";
import type { RunLink } from "./queue-row-model.js";

export function TitleIconButton({ className, ...props }: ComponentProps<typeof BareButton>) {
  return <BareButton type="button" {...props}
    className={cn(dsFocus, "relative -my-0.5 -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]", className)} />;
}

const LINK_ICON = <ArrowUpRight aria-hidden strokeWidth={1.75} className="size-3.5" />;

export function RunLinks({ links }: { links: readonly RunLink[] }) {
  const [only] = links;
  if (only === undefined) return null;
  if (links.length === 1) return <Tooltip content={only.name} variant="wrap"><TitleIconButton data-demo-row-link aria-label={only.name} onClick={event => {
    event.stopPropagation();
    only.onOpen();
  }}>{LINK_ICON}</TitleIconButton></Tooltip>;
  const label = `Open one of ${String(links.length)} linked runs`;
  return <DropdownMenu>
    <Tooltip content={label}><DropdownMenuTrigger asChild>
      <TitleIconButton data-demo-row-link aria-label={label} onClick={event => event.stopPropagation()}>{LINK_ICON}</TitleIconButton>
    </DropdownMenuTrigger></Tooltip>
    <DropdownMenuContent side="bottom" align="start" aria-label="Linked runs" className="max-w-[calc(100vw-16px)]" onClick={event => event.stopPropagation()}>
      {links.map(link => <DropdownMenuItem key={link.key} onSelect={link.onOpen}>{link.name}</DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function ReviewCount({ review: { text, name, onOpen } }: { review: QueueReview }) {
  return <Tooltip content={name} variant="wrap"><BareButton type="button" data-queue-review aria-label={name} aria-disabled={onOpen === undefined || undefined}
    onClick={event => {
      event.stopPropagation();
      onOpen?.();
    }}
    className={cn(dsText.meta, dsSize.hSm, dsFocus, dsMotion.fast, PROPOSED_STATUS.waiting.soloTone,
      "ml-auto inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap rounded-sm hover:text-[color:var(--ds-fg)] aria-disabled:cursor-default aria-disabled:text-[color:var(--ds-fg-muted)]")}>
    {text}
  </BareButton></Tooltip>;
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
          <StatusBadge status={dsStatusOf(attempt.status)} />
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

