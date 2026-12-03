import type { ComponentPropsWithoutRef } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { formatTime } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";
import { BareButton, dsBorder, dsFocus, dsIcon, dsMotion, dsRadius, dsSurface, dsText } from "../../ds/ui.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { isTerminalQueueStatus, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { FooterActions, OutcomeActionButton, type DashboardActionHandler } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { runTiming } from "../shared/status/format.js";
import { runDisplayId } from "../shared/status/run-display-model.js";
import { StatusBadge } from "../shared/status/status.js";
import { dsStatusOf, statusText, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { FactChip, HeaderChips, LinkedRunChip, ParentBackChip, QueueAttemptSelector } from "./queue-chips.js";
import { GroupMemberList } from "./queue-members.js";
import {
  isNeedsDuo, isStarting, NO_ACTIONS, NO_MEMBERS, PARKED_NOTE, PARKED_WITHHELD, queueMemberLines,
  queueMemberRollup, queueRowTitle, queueRowTitleTooltip, rowChip, STEP_TONE, stepTitle, SUBLINE_TONE,
  useAttentionAnnounce, useQueueRowName, type QueueActionsOf, type QueueBatch, type QueueItemGroup, type QueueSurfaceWire,
} from "./queue-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

/** ── small row pieces ────────────────────────────────────────────────────── */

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
          {...(onAction === undefined ? {} : { onAction })}
        />
      </div>
    </div>
  );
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
