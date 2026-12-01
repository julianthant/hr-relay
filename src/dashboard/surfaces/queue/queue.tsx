import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../../ds/primitives/dropdown-menu.js";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { AlertTriangle, ArrowRight, ArrowUpRight, ChevronDown, ChevronUp, FileText, Pause, RotateCcw, X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { useServedView } from "../../state/served-clock.js";
import {
  BareButton,
  Button,
  Chip,
  EmptyState,
  dsBorder,
  dsClip,
  dsFocus,
  dsIcon,
  dsMotion,
  dsRadius,
  dsSize,
  dsSurface,
  dsText,
} from "../../ds/ui.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { isTerminalQueueStatus, UNAVAILABLE_WORKFLOW_LABEL, type QueueMemberSelection, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import {
  FooterActions,
  OutcomeActionButton,
  type DashboardActionHandler,
} from "../shared/actions/actions.js";
import { dayLabel, plural, runTiming } from "../shared/status/format.js";
import { formatDuration, formatTime } from "../../lib/date-format.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { runDisplayId } from "../shared/status/run-display-model.js";
import { StatusBadge } from "../shared/status/status.js";
import {
  PROPOSED_STATUS,
  dsStatusOf,
  statusText,
  type ProposedStatus,
} from "../shared/status/status-model.js";
import type { QueueOrder, QueueSortKey } from "./queue-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import {
  type LinkedRunWire,
  type OperationSurfaceWire,
  type PipelineStep,
  type QueueSurfaceWire,
  bandOf,
  canViewAllMembers,
  queueMemberLines,
  queueMemberPresentation,
  queueWarningTitle,
  type QueueMemberLine,
  queueMemberKey,
  queueMemberRollup,
  partition,
  queueGateAge,
  queueRowAccessibleName,
  queueRowTitle,
  queueRowTitleTooltip,
  groupQueueAttempts,
  queueItemLayout,
  type QueueBatch,
  type QueueItemGroup,
  queueDisplayGroups,
  useAttentionAnnounce,
  isStarting,
  STARTING_LABEL,
  NEEDS_DUO_LABEL,
  NEEDS_DUO_MEANING,
  isNeedsDuo,
} from "./queue-model.js";

/** ── the queue's client-owned view state (ref frontend-backend-integration ) ─────────────────────── */

export interface QueueViewState {
  /** the row the detail panel is showing */
  selectedRunId?: string;
  selectedMember?: QueueMemberSelection;
  /** Which member WELLS are open to their tall shape. */
  openWells: ReadonlySet<string>;
  /** The workflow this queue is scoped to. A row of that workflow does not reprint its label —
 * the panel header already said it. */
  panelWorkflowId?: string;
  /** The instant the rows arrived: sorting and row names measure against it. Elapsed texts tick
 * from the mounted served clock, and show this instant when none is mounted. */
  nowIso: string;
}

export interface QueueHandlers {
  onSetBatchGrouping?: (batch: QueueBatch, grouped: boolean) => Promise<void>;
  onSelect: (runId: string) => void;
  onOpenMember?: (member: QueueRecordMember) => void;
  /** every command control on a row goes through here — see `./actions.js` */
  onAction?: DashboardActionHandler;
  /** grow this row's member well from 5 lines to 20, or back */
  onToggleWell?: (runId: string) => void;
  /** The dedicated roster route. Rendered ONLY when supplied: the full-list
 * surface is a served People section, and a disclosure */
  onOpenRoster?: (runId: string) => void;
  onPreviewAction?: (action: 'retry' | 'delete', ids: readonly string[]) => void;
  /** Mark a loaded member checked by you. This has no authority effect. */
  /** Jump to the run that delegated this one — the panel switch AND the selection */
  onOpenParent?: (parent: NonNullable<QueueSurfaceWire["parent"]>) => void;
  /** Jump to a run this row DELEGATED TO . Same shape as
 * `onOpenParent` and separate from it on purpose: the wire hands the whole */
  onOpenLinked?: (link: LinkedRunWire) => void;
  /** Double-click renames the row title in place; an empty name restores the default. Offered only when a host supplies it. */
  onRenameTitle?: (runId: string, name: string) => void;
}

/** How a surface reaches its served actions. The default is honest emptiness. */
export type QueueActionsOf = (surface: QueueSurfaceWire) => readonly ActionDescriptorWire[];

const NO_ACTIONS: QueueActionsOf = () => [];
const NO_MEMBERS: readonly QueueSurfaceWire[] = [];

/** the band ordering and its sort vocabulary live in `queue-model.ts` — see the note there */
export type { QueueSortKey };

/** ── small row pieces ────────────────────────────────────────────────────── */

/** The served pipeline, one segment per step.
 * The state vocabulary is the wire's own closed enum; each state gets a token */
const STEP_TONE: Record<PipelineStep["state"], string> = {
  done: "bg-ui-info",
  active: "bg-ui-info ring-1 ring-ui-info ring-offset-1 ring-offset-[var(--ds-surface-1)]",
  pending: "bg-[var(--ds-border)]",
  failed: "bg-[var(--ds-danger)]",
  blocked: "bg-[var(--ds-status-waiting-mark)]",
  skipped: "bg-[var(--ds-border-subtle)]",
  // the pipeline's own `cancelled` arm, in the same hue the run-detail timeline
  // draws a cancelled step: one span, one word, one colour.
  cancelled: "bg-[var(--ds-status-cancelled-mark)]",
};

/** One step, including only served measurements.
 * Ported from the demo's own `MicroSteps` title */
function stepTitle(step: PipelineStep): string {
  const duration = step.durationSec === undefined ? "" : ` ${formatDuration(step.durationSec)}`;
  const executions = step.executions === undefined ? "" : ` ×${String(step.executions)}`;
  return `${step.label}${duration}${executions} (${step.state})`;
}

function QueueProgress({ pipeline, moving }: { pipeline: QueueSurfaceWire["pipeline"]; moving: boolean }) {
  if (pipeline.length === 0) return null;
  return (
    <div
      data-queue-progress
      className="flex min-w-0 items-center gap-[var(--ds-space-tight)]"
      aria-label={`Steps: ${pipeline.map(stepTitle).join(", ")}`}
    >
      {pipeline.map((step) => (
        <span key={step.id} title={stepTitle(step)} className={cn("h-1.5 min-w-0 flex-1 rounded-full", STEP_TONE[step.state],
          moving && step.state === "active" && "relative overflow-hidden bg-ui-info/25")}>
          {/* Reduced motion stops the pulse and leaves a half-filled segment, unlike done or pending. */}
          {moving && step.state === "active" && <span aria-hidden data-queue-step-running
            className="absolute inset-y-0 left-0 w-1/2 animate-pulse bg-ui-info motion-reduce:animate-none" />}
        </span>
      ))}
    </div>
  );
}


type RowChipTone = "neutral" | "info" | "warning" | "rehearsal";

const ROW_CHIP_TONE: Record<RowChipTone, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg-quiet)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning: "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
  /* A rehearsal is not a status: the neutral chip box with the rehearsal's own quiet ink. */
  rehearsal: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-rehearsal-fg)]",
};

const rowChip = (tone: RowChipTone, extra?: string): string =>
  cn(
    // Chips truncate inside their borders; wrapping would spill values outside their track.
    "inline-flex shrink-0 items-center border text-ellipsis",
    dsClip.token,
    "h-[var(--ds-h-xs)] gap-[var(--ds-space-tight)] px-[var(--ds-space-snug)]",
    dsRadius.sm,
    dsText.micro,
    dsText.flush,
    ROW_CHIP_TONE[tone],
    extra,
  );

function HeaderChips({
  outcome,
  surface,
  status,
  nowIso,
  rollup,
}: {
  rollup?: OperationSurfaceWire["memberRollup"];
  outcome?: QueueBusinessOutcome;
  surface: QueueSurfaceWire;
  status: ProposedStatus;
  /** the bootstrap-calibrated instant every elapsed on this panel measures against */
  nowIso: string;
}) {
  const testSystems = testInstanceSystems(surface.resolvedInstances);
  return (
    <>
      {/* A run against a TEST instance can never be mistaken for a real filing,
          and a rehearsal says so before you read its receipt. */}
      {testSystems.length > 0 && (
        <span
          title={testInstanceHazardTitle(testSystems)}
          className={rowChip("info", cn(dsText.caps, "!uppercase tracking-[var(--ds-tracking-caps)]"))}
        >
          test
        </span>
      )}
      {surface.dryRun && (
        <span
          title="Dry run — this rehearsal reads the systems and writes nothing."
          className={rowChip("rehearsal", cn(dsText.caps, "!uppercase tracking-[var(--ds-tracking-caps)]"))}
        >
          dry run
        </span>
      )}
      {/* Missing warning counts imply at least one only for warning-complete rows; other statuses invent no count. */}
      {(surface.warnings.state === "present" || status === "doneWarnings") && (
        <span
          title={queueWarningTitle(surface) ?? "Finished with warnings"}
          className={rowChip("warning")}
        >
          <AlertTriangle aria-hidden className={dsIcon.sm} />
          {surface.warnings.state === "present" ? surface.warnings.count : 1}
        </span>
      )}
      <QueueStatusBadge
        surface={surface}
        nowIso={nowIso}
        status={status}
        pauseControl={surface.pauseControl}
        interrupt={surface.interrupt}
        outcome={outcome}
        cancelledBy={surface.cancelledBy}
        presentation="queue"
        {...(isNeedsDuo(surface) ? { label: NEEDS_DUO_LABEL, meaning: NEEDS_DUO_MEANING } : isStarting(surface) ? { label: STARTING_LABEL } : {})}
        hideIcon={status !== "running" && status !== "waiting" && status !== "failed"}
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

const PANEL_EXPLANATION: Record<QueueSurfaceWire["panelKind"], string> = {
  run: "Opening it shows the logs, recorded values, screenshots and operator decisions.",
  review: "Opening it shows the run's logs and review status.",
  group: "Opening it lists the people it holds, attention first, and you can open any one of them from there.",
  member: "Opening it walks the set — previous, next, and a checked mark so you keep your place in it.",
};

/** Render only the served live message; absence must not receive manufactured progress text. */
const SUBLINE_TONE: Record<ProposedStatus, string> = {
  waiting: "text-ui-info",
  failed: "text-ui-danger",
  parked: "text-[color:var(--ds-status-parked-fg)]",
  running: "text-[color:var(--ds-status-running-fg)]",
  cancelling: "text-[color:var(--ds-status-running-fg)]",
  queued: "text-[color:var(--ds-fg-muted)]",
  verifiedDone: "text-[color:var(--ds-fg-muted)]",
  doneWarnings: "text-[color:var(--ds-fg-muted)]",
  cancelled: "text-[color:var(--ds-fg-muted)]",
};

/** A parked write's outcome is unknown: the server withholds these until it is answered. */
const PARKED_WITHHELD: ReadonlySet<string> = new Set(["rerun", "delete", "cancel", "cancel-tree"]);
const PARKED_NOTE = "Open the run to check the write.";

/** One provenance line; unusually long aliases yield before the clock and controls. */
function RowFooterLine({
  surface,
  actions,
  onAction,
  nowIso,
  itemGroup,
  onSelect,
  onPreviewAction,
  retryFailed = [],
}: {
  surface: QueueSurfaceWire;
  itemGroup?: QueueItemGroup;
  onSelect: (runId: string) => void;
  actions: readonly ActionDescriptorWire[];
  onAction?: DashboardActionHandler;
  nowIso: string;
  onPreviewAction?: (action: 'retry' | 'delete') => void;
  /** One served retry per failed member of a group card. */
  retryFailed?: readonly (() => void)[];
}) {
  // Settled durations need a served end; never substitute now for an unmeasured terminal run.
  const timed = !(isTerminalQueueStatus(surface.status) && surface.endedAt.state === "absent")
    && runTiming(surface, nowIso, isTerminalQueueStatus) !== undefined;
  const groupCount = surface.surfaceKind === "operation" ? Math.max(surface.memberRollup.total - surface.memberRollup.terminal, 1) : undefined;
  return (
    <div
      data-queue-row-footer
      className={cn(
        // THE recessed plane: a fill, no line.
        "flex items-center gap-[var(--ds-space-base)] border-t px-[var(--ds-space-cozy)] py-[var(--ds-space-tight)]",
        dsBorder.subtle,
        "bg-[var(--ds-recess-bg)]",
      )}
    >
      <div
        className={cn(
          dsText.meta,
          "tabular-nums",
          "flex min-h-[var(--ds-h-sm)] min-w-0 flex-1 flex-nowrap items-center",
          "gap-[var(--ds-space-base)] text-[color:var(--ds-fg-muted)]",
        )}
      >
        <span className="shrink-0 whitespace-nowrap">{formatTime(surface.startedAt)}</span>
        <QueueAttemptSelector
          title={queueRowTitle(surface)}
          surface={surface}
          item={itemGroup}
          selectedRunId={String(surface.runId)}
          onSelect={onSelect}
        />
        {/* The compact alias is display-only; the tooltip retains the exact trace. */}
        <span className="min-w-0 truncate text-[color:var(--ds-fg-secondary)] max-[1099px]:hidden" title={surface.traceId}>
          {runDisplayId(surface.runId, surface.traceId)}
        </span>
        {timed && <RunTimingText surface={surface} nowIso={nowIso} />}
      </div>
      <div className="flex shrink-0 items-center gap-[var(--ds-space-hair)]">
        {retryFailed.length > 0 && <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
          label={`Retry ${retryFailed.length} failed`} title={`Retry the ${retryFailed.length} failed ${retryFailed.length === 1 ? "person" : "people"} only`}
          onClick={event => { event.stopPropagation(); retryFailed.forEach(run => run()); }} />}
        <FooterActions
          actions={actions}
          target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
          onPreviewAction={onPreviewAction}
          {...(groupCount === undefined ? {} : { groupCount })}
          {...(onAction === undefined ? {} : { onAction })}
        />
      </div>
    </div>
  );
}

function MemberWell({
  children,
  open,
  header,
  footer,
}: {
  children: ReactNode;
  open?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex flex-col overflow-hidden rounded-[var(--ds-radius-sm)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]">
      {header}
      <div
        className={cn(
          "min-h-0 overflow-y-auto",
          open ? "max-h-[var(--ds-h-queue-member-well-open)]" : "max-h-[var(--ds-h-queue-member-well)]",
        )}
      >
        {children}
      </div>
      {footer}
    </div>
  );
}

function MemberLine({ line, workflowLabel, selectedRunId, selected, onSelect, onSelectRun }: {
  line: QueueMemberLine;
  workflowLabel: string;
  selectedRunId?: string;
  selected: boolean;
  onSelect?: () => void;
  onSelectRun: (runId: string) => void;
}) {
  const view = queueMemberPresentation(line, selectedRunId, workflowLabel);
  const status = dsStatusOf(view.status);
  const spec = PROPOSED_STATUS[view.paused ? "queued" : status];
  const Icon = view.paused ? Pause : spec.icon;
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={line.kind === "record" && line.member.kind === "record" ? line.member.record.recordId : undefined}
    title={`${view.title} — ${view.statusAccessibleLabel.toLowerCase()}`}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
    className={cn(dsText.body, dsMotion.fast, "h-[var(--ds-h-queue-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="max-w-0 border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <Icon aria-hidden className={cn(dsIcon.sm, "shrink-0", spec.iconClass, status === "running" && !view.paused && "animate-spin motion-reduce:animate-none")} />
        <BareButton type="button" title={view.buttonTitle} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-fg)]", dsFocus)}
        >{view.title}</BareButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    <td className={cn(dsText.meta, "w-px whitespace-nowrap border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-right", view.paused ? spec.soloTone : status === "waiting" || status === "running" ? "text-ui-info" : status === "failed" ? "text-ui-danger" : spec.soloTone)}>
      <span aria-label={view.statusAccessibleLabel}>{view.statusLabel}</span>
      {view.native?.surface.workflowUnavailable === true && <span className="ml-2">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
    </td>
  </tr>;
}


const disclosureLink = cn(
  dsText.meta,
  "inline-flex cursor-pointer items-center gap-[var(--ds-space-tight)]",
  dsFocus,
  dsMotion.fast,
  "text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
);

function GroupMemberList({
  surface,
  itemKey,
  members,
  membersOf,
  state,
  handlers,
  workflowLabelOf,
}: {
  workflowLabelOf: (workflowId: string) => string;
  surface: OperationSurfaceWire | QueueBatch;
  itemKey: string;
  members: readonly QueueSurfaceWire[];
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>;
  state: QueueViewState;
  handlers: QueueHandlers;
}) {
  const ordered = queueMemberLines(surface, members);
  const rollup = queueMemberRollup(surface, members);
  const wellOpen = state.openWells.has(itemKey);
  const canExpand = ordered.length > MEMBER_WELL_LINES;
  /** Offer roster navigation only when its destination handler exists. */
  const batch = "kind" in surface ? surface : undefined;
  const title = "kind" in surface ? "Person Lookup" : queueRowTitle(surface);
  const workflowLabel = "kind" in surface ? title : workflowLabelOf(surface.workflowId);
  const canOpenRoster = batch === undefined && canViewAllMembers(rollup.total) && handlers.onOpenRoster !== undefined;
  const { onToggleWell, onOpenRoster } = handlers;

  const disclosures = (
    <>
      {canExpand && onToggleWell !== undefined && (
        <BareButton
          type="button"
          aria-expanded={wellOpen}
          onClick={(event) => {
            event.stopPropagation();
            onToggleWell(itemKey);
          }}
          className={disclosureLink}
        >
          {wellOpen ? <ChevronUp aria-hidden className={dsIcon.sm} /> : <ChevronDown aria-hidden className={dsIcon.sm} />}
          {wellOpen ? "Collapse" : "Expand"}
        </BareButton>
      )}
      {/* Inline inspection and roster navigation serve different tasks; expansion does not remove the route. */}
      {canOpenRoster && onOpenRoster !== undefined && (
        <BareButton
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (!("kind" in surface)) onOpenRoster(surface.runId);
          }}
          className={disclosureLink}
        >
          <ArrowRight aria-hidden className={dsIcon.sm} />
          View full list
        </BareButton>
      )}
    </>
  );

  const showDisclosures = (canExpand && onToggleWell !== undefined) || canOpenRoster;

  return (
    <MemberWell
      open={wellOpen && canExpand}
      header={(batch !== undefined || ordered.length > 0 && ordered.length < rollup.total) && (
        <div className={cn(dsText.meta, "flex flex-wrap items-center gap-[var(--ds-space-base)] border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
          {batch !== undefined && <span>{plural(rollup.total, "person", "people")} on this day</span>}
          {batch === undefined && ordered.length > 0 && ordered.length < rollup.total && <span>
            {ordered.length} of {plural(rollup.total, "member")} loaded
          </span>}
        </div>
      )}
      footer={
        showDisclosures ? (
          <div
            className={cn(
              "grid shrink-0 border-t border-[color:var(--ds-border-subtle)] bg-[var(--ds-surface-2)]",
              canExpand && canOpenRoster ? "grid-cols-2" : "grid-cols-1",
              "[&>button]:h-[var(--ds-h-member-line)] [&>button]:w-full [&>button]:justify-center",
              "[&>button+button]:border-l [&>button+button]:border-[color:var(--ds-border-subtle)]",
            )}
          >
            {disclosures}
          </div>
        ) : undefined
      }
    >
      <table aria-label={`Members of ${title}`} className="w-full border-collapse text-left [&_tbody>tr:last-child>td]:border-b-0">
        <thead className="sticky top-0 bg-[var(--ds-surface-2)]">
          <tr className={cn(dsText.meta, "h-[var(--ds-h-queue-member-head)] text-[color:var(--ds-fg-secondary)]")}>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] font-medium">Name</th>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] text-right font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {ordered.length === 0 && <tr><td colSpan={2} className={cn(dsText.body, "px-[var(--ds-space-base)] py-[var(--ds-space-cozy)] text-[color:var(--ds-fg-muted)]")}>Members not loaded</td></tr>}
          {ordered.map(line => {
            if (line.kind === "record") {
              const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
              return <MemberLine key={line.key} line={line} workflowLabel={workflowLabel} selected={selected} onSelectRun={handlers.onSelect}
                onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(line.member)} />;
            }
            const item = line.item;
            const visible = item.attempts.find(attempt => String(attempt.runId) === state.selectedRunId) ?? item.representative;
            const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
            return <Fragment key={line.key}>
              <MemberLine line={line} workflowLabel={workflowLabel} selectedRunId={state.selectedRunId} selected={selected}
                onSelect={() => handlers.onSelect(String(visible.runId))}
                onSelectRun={handlers.onSelect} />
              {(visible.linkedRuns.length > 0 || visible.surfaceKind === "operation" && (visible.memberRunIds.length > 0 || (visible.recordMembers?.members.length ?? 0) > 0)) && <tr><td colSpan={2}>
                {visible.linkedRuns.length > 0 && <div className="flex flex-wrap gap-2 px-3 py-2">
                  {visible.linkedRuns.map(link => <LinkedRunChip key={link.runId} link={link} onOpen={() => handlers.onOpenLinked?.(link)} />)}
                </div>}
                {visible.surfaceKind === "operation" && (visible.memberRunIds.length > 0 || (visible.recordMembers?.members.length ?? 0) > 0) && <GroupMemberList
                  surface={visible} itemKey={item.key} members={membersOf?.get(visible.runId) ?? NO_MEMBERS}
                  membersOf={membersOf} state={state} handlers={handlers} workflowLabelOf={workflowLabelOf} />}
              </td></tr>}
            </Fragment>;
          })}
        </tbody>
      </table>
    </MemberWell>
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

function ParentBackChip({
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
function LinkedRunChip({ link, onOpen }: { link: LinkedRunWire; onOpen: () => void }) {
  return (
    <PanelRedirectChip
      label={link.label}
      status={dsStatusOf(link.status)}
      title={`${link.label} — this run delegated to it and is waiting on it. `
        + `${PANEL_EXPLANATION[link.panelKind]}`}
      onOpen={onOpen}
    />
  );
}

/** Receipt facts are one served derivation; never infer absent actions or statuses from their text. */
function FactChip({ fact, grow }: { fact: { label: string; value: string }; grow: boolean }) {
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

function QueueAttemptSelector({ title, surface, item, selectedRunId, onSelect }: {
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

/* ── the row ─────────────────────────────────────────────────────────────── */

export function QueueRow({
  outcome,
  surface,
  batch,
  itemGroup,
  members = NO_MEMBERS,
  membersOf,
  state,
  handlers,
  actionsOf = NO_ACTIONS,
  workflowLabelOf,
}: {
  outcome?: QueueBusinessOutcome;
  surface: QueueSurfaceWire;
  batch?: QueueBatch;
  itemGroup?: QueueItemGroup;
  /** the joined member surfaces, for an operation row */
  members?: readonly QueueSurfaceWire[];
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>;
  state: QueueViewState;
  handlers: QueueHandlers;
  actionsOf?: QueueActionsOf;
  workflowLabelOf: (workflowId: string) => string;
}) {
  const status = dsStatusOf(batch?.status ?? surface.status);
  const announcing = useAttentionAnnounce(status);
  const selected = batch !== undefined ? [...batch.members, ...batch.history].some(row => row.runId === state.selectedRunId) : itemGroup?.attempts.some((attempt) => String(attempt.runId) === state.selectedRunId)
    ?? state.selectedRunId === surface.runId;
  const actions = batch === undefined ? actionsOf(surface) : [];
  const target = { runId: surface.runId, expectedVersion: surface.rowRevision };
  const workflowLabel = workflowLabelOf(surface.workflowId);
  /** Operation identity and visible member lists are distinct; unloaded members do not erase group chrome. */
  const memberSurface = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  const isOperation = memberSurface !== undefined;
  const memberLines = batch === undefined && surface.surfaceKind === "operation" ? queueMemberLines(surface, members) : [];
  const membersVisible = batch !== undefined || memberLines.length > 0;
  /** Hide a group’s redundant subline while its member evidence is visible. */
  const subline =
    membersVisible || surface.liveMessage.state !== "present" ? undefined : surface.liveMessage.value;
  const parent = batch === undefined ? surface.parent ?? undefined : undefined;
  /** Redirects own spare width; neighboring facts retain readable natural widths. */
  const hasRedirect = parent !== undefined || batch === undefined && surface.linkedRuns.length > 0;
  const { onAction } = handlers;
  const titleTooltip = batch === undefined ? queueRowTitleTooltip(surface) : undefined;
  const title = batch === undefined ? queueRowTitle(surface) : workflowLabel;
  const { onRenameTitle } = handlers;
  const renameTitle = batch === undefined && onRenameTitle !== undefined
    && surface.actions.some((action) => action.kind === "command" && action.command === "rename")
    ? onRenameTitle : undefined;
  const selectedBatchMember = batch === undefined ? undefined
    : batch.items.flatMap(item => item.attempts).find(attempt => attempt.runId === state.selectedRunId);
  /** The batch footer's Pause all / Stop all: one command per member still running. */
  const batchAll = (command: "pause" | "cancel") => (batch?.members ?? []).filter(member => !isTerminalQueueStatus(member.status)).flatMap(member =>
    actionsOf(member).filter(action => action.kind === "command" && action.command === command).map(action => () => onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision })));
  /** A group card retries only its failed people, each through the retry the server served on that member. */
  const retryFailed = surface.surfaceKind === "operation" ? members.flatMap(member => actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member")
    .map(action => () => onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision }))) : [];
  const batchWarnings = batch?.members.flatMap(member => member.warnings.state === "present" ? [member.warnings] : []) ?? [];
  const batchTestSystems = batch === undefined ? [] : [...new Set(batch.members.flatMap(member => testInstanceSystems(member.resolvedInstances)))];

  return (
    <div className="flex items-start gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pt-[var(--ds-space-snug)] first:pt-[var(--ds-space-cozy)] [[data-index='0']>&]:pt-[var(--ds-space-cozy)]">
        <QueueRowGroup
          onClick={event => {
            if (event.detail > 1) return;
            if (batch === undefined) handlers.onSelect(surface.runId);
          }}
          role="group"
          // Accessible row names include warning completion and gate age, never hue alone.
          surface={surface} nowIso={state.nowIso}
          {...(batch === undefined ? {} : { "aria-label": `${title} batch — ${statusText(status).toLowerCase()}` })}
          data-demo-row-id={batch === undefined ? surface.runId : undefined}
          data-queue-batch-id={batch?.id}
          className={cn(
            "group relative flex min-w-0 flex-1 cursor-pointer flex-col overflow-hidden border has-[[data-queue-open]:focus-visible]:outline has-[[data-queue-open]:focus-visible]:outline-2",
            dsRadius.lg,
            dsMotion.base,
            dsFocus,
            dsSurface.card,
            // Selection is the loud border only: no fill change, no status-coloured edge.
            selected ? dsBorder.loud : dsBorder.base,
            // THE ANNOUNCE. Lift only, so a settling card does not also flash a
            // different outline.
            announcing && cn(dsMotion.move, "-translate-y-[var(--ds-travel-sm)]"),
          )}
        >
          {batch === undefined && <QueueRowOpen type="button" data-queue-open
            surface={surface} nowIso={state.nowIso}
            aria-pressed={selected}
            onClick={event => {
              event.stopPropagation();
              handlers.onSelect(surface.runId);
            }}
            className="pointer-events-none absolute inset-0 rounded-[inherit] outline-none" />}
          <div data-queue-body className="flex min-w-0 flex-col gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pb-[var(--ds-space-cozy)] pt-[var(--ds-space-queue-top)]">
            <div className="flex min-w-0 items-center gap-x-[var(--ds-space-base)]">
              <div className="flex min-w-0 flex-1 items-center gap-[var(--ds-space-snug)]">
                <RenameableTitle
                  data-demo-row-title
                  name={title}
                  {...(renameTitle === undefined ? {} : { onRename: (name: string) => renameTitle(surface.runId, name) })}
                  inputClassName={dsText.title}
                  className={cn(
                    dsText.title,
                    // The title truncates before the labels wrap under it.
                    "min-w-0 truncate font-normal text-[color:var(--ds-fg-list)]",
                  )}
                  // A renamed row’s subject identity outranks a tooltip repeating its truncated custom name.
                  title={titleTooltip ?? title}
                />
                {/* Name workflow ownership only when the surface mixes workflows. */}
                {(surface.workflowUnavailable === true || surface.workflowId !== state.panelWorkflowId) && (
                  <span className={rowChip("neutral", cn(dsText.caps, "tracking-[var(--ds-tracking-caps)]"))}>
                    {surface.workflowUnavailable === true ? UNAVAILABLE_WORKFLOW_LABEL : workflowLabel}
                  </span>
                )}
              </div>
              <div data-queue-labels className="ml-auto flex shrink-0 flex-nowrap items-center justify-end gap-[var(--ds-space-snug)]">
                {batch !== undefined ? <>
                  {batchTestSystems.length > 0 && <span title={testInstanceHazardTitle(batchTestSystems)} className={rowChip("info")}>test</span>}
                  {batch.members.some(member => member.dryRun) && <span className={rowChip("rehearsal", cn(dsText.caps, "!uppercase tracking-[var(--ds-tracking-caps)]"))}
                    title="Includes dry-run people — rehearsals read the systems and write nothing.">dry run</span>}
                  {batchWarnings.length > 0 && <span className={rowChip("warning")} title={batchWarnings.map(warning => warning.first).join("; ")}>
                    <AlertTriangle aria-hidden className={dsIcon.sm} />{batchWarnings.reduce((total, warning) => total + warning.count, 0)}
                  </span>}
                  <StatusBadge status={status} presentation="queue" />
                  <span data-queue-member-count className={rowChip("neutral")} title="People finished without failing on this day">
                    {queueMemberRollup(batch, []).terminal - queueMemberRollup(batch, []).failed}/{batch.members.length}
                  </span>
                </> : <HeaderChips outcome={outcome} surface={surface} status={status} nowIso={state.nowIso}
                  rollup={surface.surfaceKind === "operation" ? queueMemberRollup(surface, members) : undefined} />}
              </div>
            </div>

            {/* Group previews supply identity only while their member list is hidden; absent previews invent no names. */}
            {isOperation
              && surface.surfaceKind === "operation"
              && !membersVisible
              && surface.recordMembers === undefined
              && surface.memberPreview.state === "present" && (
              <div
                className={cn(dsText.meta, "truncate text-[color:var(--ds-fg-muted)]")}
                title={surface.memberPreview.value}
              >
                {surface.memberPreview.value}
              </div>
            )}

            {status === "running" && !isOperation && <QueueProgress pipeline={surface.pipeline}
              moving={surface.pauseControl?.state !== "paused" && !isNeedsDuo(surface)} />}
            {(subline !== undefined || (status === "running" && !isOperation && surface.pipeline.length > 0)) && (
              <div
                className={cn(
                  dsText.meta,
                  "flex min-w-0 flex-wrap items-center gap-x-[var(--ds-space-base)] gap-y-[var(--ds-space-tight)]",
                  SUBLINE_TONE[batch === undefined && isStarting(surface) ? "running" : status],
                )}
              >
                <span className="line-clamp-2 min-w-0 flex-1 break-words" title={subline}>{subline}</span>
                {status === "running" && !isOperation && surface.pipeline.length > 0 && <span className="shrink-0 text-[color:var(--ds-fg-muted)]">
                  {surface.pipeline.filter((step) => step.state === "done").length} / {surface.pipeline.length} steps
                </span>}
                <OutcomeActionButton
                  actions={actions}
                  target={target}
                  {...(onAction === undefined ? {} : { onAction })}
                  className="ml-auto shrink-0"
                  /* Do not offer jumps to evidence the current card already renders. */
                  {...(status === "failed"
                    ? { omitKeys: ["open-failure", "reupload"] }
                    : status === "parked"
                      ? { omitKeys: ["open-park"] }
                      : status === "waiting"
                        ? { omitKeys: ["open-gate"] }
                        : {})}
                />
              </div>
            )}

            {status === "parked" && batch === undefined && !actions.some(action => PARKED_WITHHELD.has(action.key)) && (
              <div data-queue-parked-note className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{PARKED_NOTE}</div>
            )}

            {memberSurface !== undefined && (
              <div className="flex flex-col gap-[var(--ds-space-base)]">
                <GroupMemberList
                  surface={memberSurface}
                  itemKey={batch?.key ?? itemGroup?.key ?? String(surface.runId)}
                  members={members}
                  membersOf={membersOf}
                  state={state}
                  handlers={handlers}
                  workflowLabelOf={workflowLabelOf}
                />
              </div>
            )}

            {batch === undefined && <StartedByLine surface={surface} />}

            {/* Render only served links and receipt facts; never infer an extracted-person count from arbitrary output arrays. */}
            {batch === undefined && (parent !== undefined || surface.linkedRuns.length > 0 || surface.facts.state === "present") && (
              <div
                className={cn(
                  "flex w-full min-w-0 flex-wrap items-center",
                  "gap-x-[var(--ds-space-snug)] gap-y-[var(--ds-space-tight)]",
                )}
              >
                {surface.linkedRuns.map((link) => (
                  <LinkedRunChip key={link.runId} link={link} onOpen={() => handlers.onOpenLinked?.(link)} />
                ))}
                {parent !== undefined && (
                  <ParentBackChip parent={parent} onOpen={() => handlers.onOpenParent?.(parent)} />
                )}
                {surface.facts.state === "present"
                  && surface.facts.value.map((fact) => (
                    <FactChip key={fact.label} fact={fact} grow={!hasRedirect} />
                  ))}
              </div>
            )}
          </div>

          {batch !== undefined ? <div data-queue-row-footer className={cn(dsText.meta, "tabular-nums", dsBorder.subtle,
            "flex items-center gap-[var(--ds-space-base)] border-t bg-[var(--ds-recess-bg)] px-[var(--ds-space-cozy)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
            <div className="flex min-h-[var(--ds-h-sm)] min-w-0 flex-1 items-center gap-[var(--ds-space-base)]">
              <span className="shrink-0 whitespace-nowrap">{formatTime(batch.startedAt)}</span>
              <span className="min-w-0 truncate" title={`Batch ${batch.id}`}>Batch {batch.id.slice(0, 8)}</span>
              <RunTimingText surface={batch} nowIso={state.nowIso} />
            </div>
            <div data-queue-member-actions role="group"
              aria-label={selectedBatchMember === undefined ? "Person actions — no person selected" : `Actions for ${queueRowTitle(selectedBatchMember)}, attempt ${selectedBatchMember.attempt}`}
              title={selectedBatchMember === undefined ? "Select a person for run actions"
                : `${queueRowTitle(selectedBatchMember)} · attempt ${selectedBatchMember.attempt} · run ${selectedBatchMember.runId} · revision ${selectedBatchMember.rowRevision}`}
              className="flex shrink-0 items-center gap-[var(--ds-space-tight)]">
              {([["pause", "Pause all", <Pause key="p" aria-hidden className={dsIcon.md} />], ["cancel", "Stop all", <X key="x" aria-hidden className={dsIcon.md} />]] as const).map(([command, word, icon]) => {
                const each = batchAll(command);
                return each.length === 0 ? null : <IconActionButton key={command} tone="muted" icon={icon} label={`${word} ${each.length}`}
                  onClick={event => { event.stopPropagation(); each.forEach(run => run()); }} />;
              })}
              <span className="sr-only">{selectedBatchMember === undefined ? "Select a person for run actions" : `Selected person: ${queueRowTitle(selectedBatchMember)}, attempt ${selectedBatchMember.attempt}`}</span>
              {selectedBatchMember !== undefined && <FooterActions actions={actionsOf(selectedBatchMember)}
                target={{ runId: selectedBatchMember.runId, expectedVersion: selectedBatchMember.rowRevision }}
                {...(onAction === undefined ? {} : { onAction })} />}
            </div>
          </div> : <RowFooterLine
            surface={surface}
            actions={actions}
            {...(handlers.onPreviewAction === undefined ? {} : { onPreviewAction: (action: 'retry' | 'delete') => handlers.onPreviewAction?.(action, [surface.runId]) })}
            {...(onAction === undefined ? {} : { onAction })}
            nowIso={state.nowIso}
            itemGroup={itemGroup}
            onSelect={handlers.onSelect}
            retryFailed={retryFailed}
          />}
        </QueueRowGroup>
    </div>
  );
}

function useQueueRowName(surface: QueueSurfaceWire, nowIso: string): string {
  return useServedView(nowIso, now => queueRowAccessibleName(surface, now));
}

/** The row names carry the gate age, so they tick here; the row inside them keeps its last render. */
function QueueRowGroup({ surface, nowIso, ...props }: ComponentPropsWithoutRef<"div"> & { surface: QueueSurfaceWire; nowIso: string }) {
  const name = useQueueRowName(surface, nowIso);
  return <div aria-label={name} {...props} />;
}

function QueueRowOpen({ surface, nowIso, ...props }: ComponentPropsWithoutRef<typeof BareButton> & { surface: QueueSurfaceWire; nowIso: string }) {
  return <BareButton {...props} aria-label={useQueueRowName(surface, nowIso)} />;
}

/** A run's elapsed or settled duration ticks here so its row does not re-render every second. */
function RunTimingText({ surface, nowIso }: { surface: Parameters<typeof runTiming>[0]; nowIso: string }) {
  const text = useServedView(nowIso, now => runTiming(surface, now, isTerminalQueueStatus)?.text);
  return <span className="shrink-0 whitespace-nowrap" title={runTiming(surface, nowIso, isTerminalQueueStatus)?.title}>{text}</span>;
}

/** The badge carries the gate age, so it ticks here and the chips beside it do not. */
function QueueStatusBadge({ surface, nowIso, ...props }: ComponentPropsWithoutRef<typeof StatusBadge> & { surface: QueueSurfaceWire; nowIso: string }) {
  /** Share served gate age with accessible naming; updatedAt must not make old gates appear young. */
  const age = useServedView(nowIso, now => queueGateAge(surface, now));
  return <StatusBadge {...props} {...(age === undefined ? {} : { age })} />;
}

/** Filter empty states use the status vocabulary, never raw wire keys. */
export type QueueFilterScope = { kind: "needsYou" } | { kind: "status"; word: string };

const MemoQueueRow = memo(QueueRow, (before, after) => {
  const shallowEqual = (left: object, right: object): boolean => {
    const entries = Object.entries(left);
    return entries.length === Object.keys(right).length
      && entries.every(([key, value]) => value === Reflect.get(right, key));
  };
  const { state: beforeState, handlers: beforeHandlers, ...beforeProps } = before;
  const { state: afterState, handlers: afterHandlers, ...afterProps } = after;
  const { selectedRunId: beforeSelected, ...beforeView } = beforeState;
  const { selectedRunId: afterSelected, ...afterView } = afterState;
  if (!shallowEqual(beforeProps, afterProps) || !shallowEqual(beforeHandlers, afterHandlers)
    || !shallowEqual(beforeView, afterView)) return false;
  if (beforeSelected === afterSelected) return true;
  const belongs = (id: string | undefined): boolean => {
    if (id === undefined) return false;
    if (String(after.surface.runId) === id || after.itemGroup?.attempts.some(attempt => String(attempt.runId) === id)
      || after.members?.some(member => String(member.runId) === id)
      || after.batch?.items.some(item => item.attempts.some(attempt => attempt.runId === id))) return true;
    const descendants = new Set([String(after.surface.runId)]);
    for (const parentId of descendants) for (const member of after.membersOf?.get(parentId) ?? []) {
      if (member.runId === id) return true;
      descendants.add(member.runId);
    }
    return false;
  };
  return !belongs(beforeSelected) && !belongs(afterSelected);
});

/** Short days mount every row; longer ones mount only the rows near the viewport. */
const QUEUE_WINDOW_FROM = 100;

/** Keep memoized queue props stable between deliberate live-clock ticks. */
export const QueuePanel = memo(function QueuePanel({
  outcomes,
  surfaces,
  state,
  handlers,
  actionsOf = NO_ACTIONS,
  workflowLabelOf,
  panelLabel,
  day,
  isToday = false,
  onStartRun,
  filter,
  sort = "attention",
  order,
  sortNowIso = state.nowIso,
  header,
  renderBody,
}: {
  outcomes?: ReadonlyMap<string, QueueBusinessOutcome>;
  /** the day's flat queue projection, already scoped to this panel's workflow */
  surfaces: readonly QueueSurfaceWire[];
  state: QueueViewState;
  handlers: QueueHandlers;
  actionsOf?: QueueActionsOf;
  workflowLabelOf: (workflowId: string) => string;
  /** the Workflow Panel entry this queue is scoped to — the header's one word */
  panelLabel: string;
  /** the day partition these rows came from, as `YYYY-MM-DD` */
  day: string;
  /** opens the Start run dialog from an empty day */
  onStartRun?: () => void;
  /** Finished today applies only to the live day partition. */
  isToday?: boolean;
  /** the active filter, absent when the scope is `All` */
  filter?: QueueFilterScope;
  /** the toolbar's ordering control; the default passes the projection through */
  sort?: QueueSortKey;
  /** the order inside each group while `sort` is Attention first */
  order?: QueueOrder;
  /** The instant the order measures against; the keyboard order reads the same one. */
  sortNowIso?: string;
  header?: ReactNode;
  renderBody?: (body: ReactNode) => ReactNode;
}) {
  const { top, membersOf } = useMemo(() => partition(surfaces), [surfaces]);
  const { displayTop, itemByRunId } = useMemo(() => queueItemLayout(top), [top]);
  const bands = queueDisplayGroups(displayTop, sort, sortNowIso, order);
  const grouped = displayTop.some(row => "kind" in row);

  /** The digest counts drawn finished rows; it cannot replace authoritative day totals. */
  const finished = displayTop.filter((surface) => bandOf(dsStatusOf(surface.status)) === "finished");
  const digestOf = (status: ProposedStatus): number =>
    finished.filter((surface) => dsStatusOf(surface.status) === status).length;
  const digest = {
    done: digestOf("verifiedDone"),
    warned: digestOf("doneWarnings"),
    failed: digestOf("failed"),
    cancelled: digestOf("cancelled"),
  };

  type Line = { kind: "band"; band: (typeof bands)[number] } | { kind: "digest" } | { kind: "row"; surface: (typeof bands)[number]["rows"][number] };
  const lines: Line[] = bands.flatMap(band => band.rows.length === 0 ? [] : [
    ...(band.key === null ? [] : [{ kind: "band" as const, band }]),
    // Day-finished outcomes show only under All; a filtered subset cannot claim day totals.
    ...(band.key === "finished" && filter === undefined ? [{ kind: "digest" as const }] : []),
    ...band.rows.map(surface => ({ kind: "row" as const, surface })),
  ]);
  const holds = (surface: Extract<Line, { kind: "row" }>["surface"], runId: string): boolean => {
    if ("kind" in surface) return [...surface.members, ...surface.history].some(row => String(row.runId) === runId);
    const item = itemByRunId.get(String(surface.runId));
    return (item?.attempts ?? []).some(attempt => String(attempt.runId) === runId)
      || (membersOf.get(String(surface.runId)) ?? NO_MEMBERS).some(member => String(member.runId) === runId);
  };
  const windowed = lines.length > QUEUE_WINDOW_FROM;
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const list = useRef<VirtuosoHandle>(null);
  const selectedRunId = state.selectedRunId;
  useEffect(() => {
    if (selectedRunId === undefined) return;
    const index = lines.findIndex(line => line.kind === "row" && holds(line.surface, selectedRunId));
    // Keyboard selection can land on a row outside the window; bring it in without moving a visible one.
    if (index >= 0) list.current?.scrollIntoView({ index, behavior: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection scrolls; live reorders must not pull the view back
  }, [selectedRunId]);
  const renderLine = (line: Line): ReactNode => {
    if (line.kind === "digest") return <div key="digest" data-queue-digest
      className={cn(
        dsText.meta,
        "mx-[var(--ds-space-cozy)] mt-[var(--ds-space-base)] flex flex-wrap items-center border border-dashed",
        "gap-x-[var(--ds-space-cozy)] gap-y-[var(--ds-space-tight)] px-[var(--ds-space-cozy)] py-[var(--ds-space-snug)]",
        dsRadius.md,
        dsBorder.base,
        "text-[color:var(--ds-fg-muted)]",
      )}
    >
      <span className="font-semibold text-[color:var(--ds-fg-secondary)]">{isToday ? "Today:" : `${dayLabel(day)}:`}</span>
      <span title={grouped ? "Completed Queue rows; each Lookup batch counts once. Run totals remain in the status filters." : undefined}>
        <span className="font-semibold text-[color:var(--ds-success-fg)]">{digest.done}</span> completed
      </span>
      {digest.warned > 0 && <span className="text-[color:var(--ds-status-waiting-fg)]"><span className="font-semibold">{digest.warned}</span> with warnings</span>}
      {digest.failed > 0 && <span className="text-[color:var(--ds-status-failed-fg)]"><span className="font-semibold">{digest.failed}</span> failed</span>}
      {digest.cancelled > 0 && <span><span className="font-semibold">{digest.cancelled}</span> cancelled</span>}
    </div>;
    if (line.kind === "band") {
      const band = line.band;
      return <div key={`band:${band.key}`} data-queue-band={band.key}
        className={cn(
          dsText.caps,
          "mx-[var(--ds-space-cozy)] mt-[var(--ds-space-loose)] mb-[var(--ds-space-snug)] flex items-center gap-[var(--ds-space-base)] !font-semibold !uppercase tracking-[var(--ds-tracking-caps)]",
          band.key === "attention"
            ? "!text-[color:var(--ds-status-waiting-fg)]"
            : "!text-[color:var(--ds-fg-muted)]",
        )}
      >
        {/* `Finished today` is only true on today's partition. */}
        {band.key === "finished" && !isToday ? "Finished" : band.label}
        {/* Band counts describe visible rows; day totals belong to the served status projection. */}
        <span
          title={grouped ? "Displayed rows; each Lookup batch counts once." : undefined}
          className={cn(
            dsText.nums,
            dsText.micro,
            "inline-flex h-[var(--ds-h-xs)] items-center rounded-full border px-[var(--ds-space-snug)]",
            band.key === "attention" ? "border-[color:var(--ds-status-waiting-border)]" : dsBorder.base,
          )}
        >
          {band.rows.length}
        </span>
        <span aria-hidden className="h-px flex-1 bg-[var(--ds-border-subtle)]" />
      </div>;
    }
    const surface = line.surface;
    if ("kind" in surface) return <MemoQueueRow key={surface.key} batch={surface} surface={surface.representative}
      state={state} handlers={handlers} actionsOf={actionsOf} workflowLabelOf={workflowLabelOf} />;
    const item = itemByRunId.get(String(surface.runId));
    if (item === undefined) throw new Error(`queue row lost item ${String(surface.itemId)}`);
    const selectedAttempt = item.attempts.find((attempt) => String(attempt.runId) === state.selectedRunId);
    const visible = selectedAttempt ?? item.representative;
    return <MemoQueueRow
      key={item.key}
      surface={visible}
      outcome={outcomes?.get(String(visible.runId))}
      itemGroup={item}
      members={membersOf.get(String(visible.runId)) ?? NO_MEMBERS}
      membersOf={membersOf}
      state={state}
      handlers={handlers}
      actionsOf={actionsOf}
      workflowLabelOf={workflowLabelOf}
    />;
  };

  const body = (
      <div ref={setScroller} data-queue-scroll className="min-h-0 flex-1 overflow-y-auto pb-3">
        {top.length === 0 && (
          <EmptyState
            className="mx-[var(--ds-space-cozy)] mt-[var(--ds-space-cozy)]"
            icon={<FileText aria-hidden className={dsIcon.lg} />}
            title={filter === undefined
              ? "No runs on this day"
              : filter.kind === "needsYou"
                ? `No ${panelLabel} runs need your attention`
                : `No ${panelLabel} runs are ${filter.word}`}
            {...(filter === undefined ? {} : { description: "Clear the filter to see all runs." })}
            {...(filter === undefined && onStartRun !== undefined ? { action: <Button size="sm" variant="secondary" onClick={onStartRun}>Start run</Button> } : {})}
          />
        )}
        {windowed
          ? scroller !== null && <Virtuoso ref={list} customScrollParent={scroller} data={lines} increaseViewportBy={400}
            computeItemKey={(_, line) => line.kind === "band" ? `band:${line.band.key}` : line.kind === "digest" ? "digest" : "kind" in line.surface ? line.surface.key : itemByRunId.get(String(line.surface.runId))?.key ?? String(line.surface.runId)}
            // flow-root keeps a band label's margin inside the measured item
            itemContent={(_, line) => <div className="flow-root">{renderLine(line)}</div>} />
          : lines.map(renderLine)}
      </div>
  );
  return <section aria-label="Queue" className={cn("flex min-h-0 flex-col overflow-hidden border", dsRadius.lg, dsBorder.base, dsSurface.card)}>
    {renderBody ? renderBody(body) : <>{header ?? <div className={cn("flex shrink-0 items-center border-b px-3", dsSize.hBar, dsBorder.subtle)}><h2 className={cn(dsText.title, "truncate font-medium")}>{panelLabel}</h2></div>}{body}</>}
  </section>;
});
