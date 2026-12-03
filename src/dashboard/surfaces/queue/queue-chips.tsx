import { useState, type ComponentPropsWithoutRef } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../../ds/primitives/dropdown-menu.js";
import { BareButton, Chip, dsBorder, dsClip, dsFocus, dsIcon, dsMotion, dsRadius, dsText } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import { useServedView } from "../../state/served-clock.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueMemberSelection } from "../../../models/dashboard/projection.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf, statusText, type ProposedStatus, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import {
  groupQueueAttempts, queueGateAge, type OperationSurfaceWire, type QueueItemGroup, type QueueSurfaceWire,
} from "./queue-model.js";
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
  /** the bootstrap-calibrated instant every elapsed on this panel measures against */
  nowIso: string;
}) {
  const { chips, badge } = view;
  return (
    <>
      {/* A run against a TEST instance can never be mistaken for a real filing,
          and a rehearsal says so before you read its receipt. */}
      {chips.test !== undefined && (
        <span
          title={chips.test.title}
          className={chips.test.className}
        >
          test
        </span>
      )}
      {chips.rehearsal !== undefined && (
        <span
          title={chips.rehearsal.title}
          className={chips.rehearsal.className}
        >
          dry run
        </span>
      )}
      {/* Missing warning counts imply at least one only for warning-complete rows; other statuses invent no count. */}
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
        {...badge}
        outcome={outcome}
        presentation="queue"
      />
      {surface.surfaceKind === "operation" && (() => {
        const counts = rollup ?? surface.memberRollup;
        // A failed person is settled but not finished well: the counter counts only the others.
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

/* ── cross-panel routes ──────────────────────────────────────────────────── */

/** Redirects keep one recognizable shape and complete labels across wrapping rows. */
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
  onOpen,
}: {
  label: string;
  status: ProposedStatus;
  title: string;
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
      aria-label={title}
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

/** Use served child label, status and route; current-day lookup loses cross-day links. */
export function LinkedRunChip({ view, onOpen }: { view: ReturnType<typeof linkedRunPresentation>; onOpen: () => void }) {
  return <PanelRedirectChip label={view.link.label} status={view.status} title={view.title} onOpen={onOpen} />;
}

/** Receipt facts are one served derivation; never infer absent actions or statuses from their text. */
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
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild><BareButton type="button" aria-label={`Attempts for ${title}`} title={`Attempt ${dayNumber(surface.runId)}`} onClick={event => event.stopPropagation()}
      className={cn("inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-caption text-ui-muted hover:bg-ui-hover hover:text-ui-primary", dsFocus)}>
      #{dayNumber(surface.runId)}<ChevronDown aria-hidden className="size-3" />
    </BareButton></DropdownMenuTrigger>
    <DropdownMenuContent side="top" aria-label={`Attempts for ${title}`} className="w-56 max-w-[calc(100vw-16px)]" onClick={event => event.stopPropagation()}>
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

/** The badge carries the gate age, so it ticks here and the chips beside it do not. */
function QueueStatusBadge({ surface, nowIso, ...props }: ComponentPropsWithoutRef<typeof StatusBadge> & { surface: QueueSurfaceWire; nowIso: string }) {
  /** Share served gate age with accessible naming; updatedAt must not make old gates appear young. */
  const age = useServedView(nowIso, now => queueGateAge(surface, now));
  return <StatusBadge {...props} {...(age === undefined ? {} : { age })} />;
}
