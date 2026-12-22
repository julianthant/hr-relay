import { useState, type ComponentPropsWithoutRef } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../ds/primitives/dropdown-menu.js";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../../ds/primitives/dropdown-menu-selection.js";
import { BareButton, Chip } from "../../ds/ui.js";
import { dsBorder, dsClip, dsFocus, dsIcon, dsMotion, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useServedView } from "../../state/served-clock.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueMemberSelection } from "../../../models/dashboard/projection.js";
import { DryRunMark } from "../run-detail/run-state-chips.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf, statusText, type ProposedStatus, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import { queueGateAge, type OperationSurfaceWire, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import type { linkedRunPresentation, RowView } from "./queue-row-model.js";

export function HeaderChips({
  outcome,
  surface,
  view,
  nowIso,
  rollup,
}: {
  rollup?: OperationSurfaceWire["memberRollup"];
  outcome?: QueueBusinessOutcome;
  surface: QueueSurfaceWire;
  view: Pick<RowView, "badge" | "chips">;
  nowIso: string;
}) {
  const { chips, badge } = view;
  return (
    <>
      {}
      {chips.test !== undefined && (
        <span
          title={chips.test.title}
          className={chips.test.className}
        >
          test
        </span>
      )}
      {chips.rehearsal !== undefined && <DryRunMark title={chips.rehearsal.title} />}
      {}
      {chips.warning !== undefined && (
        <span
          title={chips.warning.title}
          className={chips.warning.className}
        >
          <AlertTriangle aria-hidden className={dsIcon.sm} />
          {chips.warning.count}
        </span>
      )}
      <QueueStatusBadge
        surface={surface}
        nowIso={nowIso}
        badge={{ ...badge, outcome, presentation: "queue" }}
      />
      {surface.surfaceKind === "operation" && (() => {
        const counts = rollup ?? surface.memberRollup;
        const finished = counts.terminal - counts.failed;
        const words = `${finished} of ${counts.total} finished; ${counts.failed} failed`;
        return (
          <span
            data-queue-member-count
            title={words}
            aria-label={words}
            className={cn(dsText.meta, "tabular-nums", dsRadius.sm, dsBorder.base,
              "inline-flex h-[var(--ds-h-xs)] min-w-[var(--ds-w-queue-counter)] items-center justify-center whitespace-nowrap border bg-[var(--ds-surface-2)] px-[var(--ds-space-tight)] text-[color:var(--ds-fg-secondary)]")}
          >
            {finished}/{counts.total}
          </span>
        );
      })()}
    </>
  );
}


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


function PanelRedirectChip({
  label,
  status,
  title,
  name,
  onOpen,
}: {
  label: string;
  status: ProposedStatus;
  title?: string | undefined;
  name?: string | undefined;
  onOpen: () => void;
}) {
  return (
    <BareButton
      type="button"
      data-demo-row-link
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      title={title}
      aria-label={name ?? title}
      className={cn(linkChip, "min-w-max flex-1 justify-start")}
    >
      <span className="whitespace-nowrap">
        {label} · {statusText(status).toLowerCase()}
      </span>
      <ArrowUpRight aria-hidden className="size-3 shrink-0" />
    </BareButton>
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
      title={`${parent.label} · ${parent.title} — the run that delegated this one`}
      onOpen={onOpen}
    />
  );
}

export function LinkedRunChip({ view, onOpen }: { view: ReturnType<typeof linkedRunPresentation>; onOpen: () => void }) {
  const name = `${view.link.label} · ${statusText(view.status).toLowerCase()}`;
  return <PanelRedirectChip label={view.link.label} status={view.status} title={view.title} name={name} onOpen={onOpen} />;
}

export function FactChip({ fact, grow }: { fact: { label: string; value: string }; grow: boolean }) {
  return (
    <span
      className={grow ? "max-w-full" : "shrink-0"}
      style={grow ? { flexGrow: 1, flexShrink: 0, flexBasis: "max-content" } : undefined}
    >
      <Chip label={fact.label} title={`${fact.label} ${fact.value}`} className="w-full max-w-full">
        {fact.value}
      </Chip>
    </span>
  );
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
  if (attempts.length < 2) return <span title={`Attempt ${dayNumber(surface.runId)}`} className="inline-flex h-6 shrink-0 items-center px-1.5 text-caption text-ui-muted">#{dayNumber(surface.runId)}</span>;
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild><BareButton type="button" aria-label={`Attempts for ${title}`} title={`Attempt ${dayNumber(surface.runId)}`} onClick={event => event.stopPropagation()}
      className={cn("inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-caption text-ui-muted hover:bg-ui-hover hover:text-ui-primary", dsFocus)}>
      #{dayNumber(surface.runId)}<ChevronDown aria-hidden className="size-3" />
    </BareButton></DropdownMenuTrigger>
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

function QueueStatusBadge({ surface, nowIso, badge }: Readonly<{ surface: QueueSurfaceWire; nowIso: string; badge: ComponentPropsWithoutRef<typeof StatusBadge> }>) {
  const age = useServedView(nowIso, now => queueGateAge(surface, now));
  return <StatusBadge {...badge} {...(age === undefined ? {} : { age })} />;
}
