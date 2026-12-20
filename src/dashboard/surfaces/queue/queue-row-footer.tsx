import { RotateCcw } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { useServedView } from "../../state/served-clock.js";
import { dsBorder, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { FooterActions } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { runTiming } from "../shared/status/format.js";
import { runDisplayId } from "../shared/status/run-display-model.js";
import { QueueAttemptSelector } from "./queue-chips.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { queueRowTitle } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function RunTimingText({ surface, nowIso }: { surface: Parameters<typeof runTiming>[0]; nowIso: string }) {
  const text = useServedView(nowIso, now => runTiming(surface, now, isTerminalQueueStatus)?.text);
  return <span className="shrink-0 whitespace-nowrap" title={runTiming(surface, nowIso, isTerminalQueueStatus)?.title}>{text}</span>;
}

function RowFooterLine({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const reason = useDashboardReadOnlyReason();
  const { surface, itemGroup, handlers } = row;
  const { onAction, onPreviewAction } = handlers;
  const nowIso = row.state.nowIso;
  const retryFailed: readonly (() => void)[] = surface.surfaceKind !== "operation" ? [] : derived.members.flatMap(member => derived.actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member")
    .map(action => () => onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision })));
  const timed = !(isTerminalQueueStatus(surface.status) && surface.endedAt.state === "absent")
    && runTiming(surface, nowIso, isTerminalQueueStatus) !== undefined;
  return (
    <div
      data-queue-row-footer
      className={cn(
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
          onSelect={handlers.onSelect}
        />
        <span className="min-w-0 truncate text-[color:var(--ds-fg-secondary)] max-[1099px]:hidden" title={surface.traceId}>
          {runDisplayId(surface.runId, surface.traceId)}
        </span>
        {timed && <RunTimingText surface={surface} nowIso={nowIso} />}
      </div>
      <div className="flex shrink-0 items-center gap-[var(--ds-space-hair)]">
        {retryFailed.length > 0 && <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
          disabled={reason !== undefined} label={`Retry ${retryFailed.length} failed`} title={`Retry the ${retryFailed.length} failed ${retryFailed.length === 1 ? "person" : "people"} only`}
          onClick={event => { event.stopPropagation(); retryFailed.forEach(run => run()); }} />}
        <FooterActions
          actions={derived.actions}
          target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
          {...(onPreviewAction === undefined ? {} : { onPreviewAction: (action: 'retry' | 'delete') => onPreviewAction(action, [surface.runId]) })}
          {...(onAction === undefined ? {} : { onAction })}
        />
      </div>
    </div>
  );
}

function batchFooterLine(row: QueueRowProps, derived: RowDerived, batch: QueueBatch) {
  const { onAction } = row.handlers;
  const { nowIso, selectedRunId } = row.state;
  const { actionsOf } = derived;
  const member = batch.items.flatMap(item => item.attempts).find(attempt => attempt.runId === selectedRunId);
  const name = member === undefined ? undefined : queueRowTitle(member);
  return <div data-queue-row-footer className={cn(dsText.meta, "tabular-nums", dsBorder.subtle,
    "flex items-center gap-[var(--ds-space-base)] border-t bg-[var(--ds-recess-bg)] px-[var(--ds-space-cozy)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
    <div className="flex min-h-[var(--ds-h-sm)] min-w-0 flex-1 items-center gap-[var(--ds-space-base)]">
      <span className="shrink-0 whitespace-nowrap">{formatTime(batch.startedAt)}</span>
      <span className="min-w-0 truncate" title={`Batch ${batch.id}`}>Batch {batch.id.slice(0, 8)}</span>
      <RunTimingText surface={batch} nowIso={nowIso} />
    </div>
    <div data-queue-member-actions role="group"
      aria-label={member === undefined ? "Person actions — no person selected" : `Actions for ${name}, attempt ${member.attempt}`}
      title={member === undefined ? "Select a person for run actions"
        : `${name} · attempt ${member.attempt} · run ${member.runId} · revision ${member.rowRevision}`}
      className="flex shrink-0 items-center gap-[var(--ds-space-tight)]">
      <span className="sr-only">{member === undefined ? "Select a person for run actions" : `Selected person: ${name}, attempt ${member.attempt}`}</span>
      {member !== undefined && <FooterActions actions={actionsOf(member)}
        target={{ runId: member.runId, expectedVersion: member.rowRevision }}
        {...(onAction === undefined ? {} : { onAction })} />}
    </div>
  </div>;
}

export function QueueRowFooter({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  return row.batch === undefined ? <RowFooterLine row={row} derived={derived} /> : batchFooterLine(row, derived, row.batch);
}
