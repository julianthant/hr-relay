import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { BareButton, dsBorder, dsFocus, dsMotion, dsRadius, dsSurface } from "../../ds/ui.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { statusText, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { NO_ACTIONS, NO_MEMBERS, queueMemberLines, type QueueActionsOf } from "./queue-members-model.js";
import { queueRowTitle, useAttentionAnnounce, useQueueRowName, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import { RowMemberList, RowMemberPreview, RowProgress, RowRedirects } from "./queue-row-details.js";
import { QueueRowFooter } from "./queue-row-footer.js";
import { RowHeading } from "./queue-row-header.js";
import { rowPresentation, type RowView } from "./queue-row-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

export interface QueueRowProps {
  outcome?: QueueBusinessOutcome;
  surface: QueueSurfaceWire;
  batch?: QueueBatch;
  itemGroup?: QueueItemGroup;
  members?: readonly QueueSurfaceWire[];
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>;
  state: QueueViewState;
  handlers: QueueHandlers;
  actionsOf?: QueueActionsOf;
  workflowLabelOf: (workflowId: string) => string;
}

export interface RowDerived {
  readonly members: readonly QueueSurfaceWire[];
  readonly actionsOf: QueueActionsOf;
  readonly actions: readonly ActionDescriptorWire[];
  readonly workflowLabel: string;
  readonly membersVisible: boolean;
  readonly title: string;
  readonly view: RowView;
}

function rowMembersVisible(surface: QueueSurfaceWire, batch: QueueBatch | undefined, members: readonly QueueSurfaceWire[], membersOf: QueueRowProps["membersOf"]): boolean {
  return batch !== undefined || (surface.surfaceKind === "operation" && queueMemberLines(surface, members, membersOf).length > 0);
}

function deriveRow(row: QueueRowProps): RowDerived {
  const { surface, batch, itemGroup } = row;
  const members = row.members ?? NO_MEMBERS;
  const actionsOf = row.actionsOf ?? NO_ACTIONS;
  const actions = batch === undefined ? actionsOf(surface) : [];
  const workflowLabel = row.workflowLabelOf(surface.workflowId);
  const membersVisible = rowMembersVisible(surface, batch, members, row.membersOf);
  const view = rowPresentation(surface, { actions, batch, membersVisible, ...(itemGroup === undefined ? {} : { bandStatus: itemGroup.representative.status }) });
  return { members, actionsOf, actions, workflowLabel, membersVisible, view, title: batch === undefined ? queueRowTitle(surface) : workflowLabel };
}

function isRowSelected({ surface, batch, itemGroup, state }: QueueRowProps): boolean {
  if (batch !== undefined) return [...batch.members, ...batch.history].some(row => row.runId === state.selectedRunId);
  return itemGroup?.attempts.some((attempt) => String(attempt.runId) === state.selectedRunId)
    ?? state.selectedRunId === surface.runId;
}

function QueueRowGroup({ surface, nowIso, ...props }: ComponentPropsWithoutRef<"div"> & { surface: QueueSurfaceWire; nowIso: string }) {
  const name = useQueueRowName(surface, nowIso);
  return <div aria-label={name} {...props} />;
}

function QueueRowOpen({ surface, nowIso, ...props }: ComponentPropsWithoutRef<typeof BareButton> & { surface: QueueSurfaceWire; nowIso: string }) {
  return <BareButton {...props} aria-label={useQueueRowName(surface, nowIso)} />;
}

function RowFrame({ row, derived, announcing, children }: { row: QueueRowProps; derived: RowDerived; announcing: boolean; children: ReactNode }) {
  const { surface, batch, state, handlers } = row;
  const selected = isRowSelected(row);
  return (
    <QueueRowGroup
      onClick={event => {
        if (event.detail > 1) return;
        if (batch === undefined) handlers.onSelect(surface.runId);
      }}
      role="group"
      surface={surface} nowIso={state.nowIso}
      {...(batch === undefined ? {} : { "aria-label": `${derived.title} batch — ${statusText(derived.view.badge.status).toLowerCase()}` })}
      data-demo-row-id={batch === undefined ? surface.runId : undefined}
      data-queue-batch-id={batch?.id}
      className={cn(
        "group relative flex min-w-0 flex-1 cursor-pointer flex-col overflow-hidden border has-[[data-queue-open]:focus-visible]:outline has-[[data-queue-open]:focus-visible]:outline-2",
        dsRadius.lg,
        dsMotion.base,
        dsFocus,
        dsSurface.card,
        selected ? dsBorder.loud : dsBorder.base,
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
      {children}
    </QueueRowGroup>
  );
}

function RowBody({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  return (
    <div data-queue-body className="flex min-w-0 flex-col gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pb-[var(--ds-space-cozy)] pt-[var(--ds-space-queue-top)]">
      <RowHeading row={row} derived={derived} />
      <RowMemberPreview surface={row.surface} membersVisible={derived.membersVisible} />
      <RowProgress row={row} derived={derived} />
      <RowMemberList row={row} derived={derived} />
      {row.batch === undefined && <StartedByLine surface={row.surface} />}
      <RowRedirects row={row} derived={derived} />
    </div>
  );
}

export function QueueRow(row: QueueRowProps) {
  const derived = deriveRow(row);
  const announcing = useAttentionAnnounce(derived.view.badge.status);
  return (
    <div className="flex items-start gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pt-[var(--ds-space-snug)] first:pt-[var(--ds-space-cozy)] [[data-index='0']>&]:pt-[var(--ds-space-cozy)]">
      <RowFrame row={row} derived={derived} announcing={announcing}>
        <RowBody row={row} derived={derived} />
        <QueueRowFooter row={row} derived={derived} />
      </RowFrame>
    </div>
  );
}
