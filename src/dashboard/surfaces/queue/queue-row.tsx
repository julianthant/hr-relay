import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/class-names.js";
import type { BareButton } from "../../ds/ui.js";
import { dsBorder, dsFocus, dsMotion, dsRadius, dsSurface } from "../../ds/theme/tokens.js";
import { statusText, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { NO_ACTIONS, NO_MEMBERS, queueMemberLines, type QueueActionsOf } from "./queue-members-model.js";
import { queueRowTitle, useAttentionAnnounce, useQueueRowName, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import { CutTitleButton } from "./queue-focus.js";
import { RowDetails } from "./queue-row-details.js";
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

function deriveRow(row: QueueRowProps): RowDerived {
  const { surface, batch, itemGroup } = row;
  const members = row.members ?? NO_MEMBERS;
  const actionsOf = row.actionsOf ?? NO_ACTIONS;
  const actions = batch === undefined ? actionsOf(surface) : [];
  const workflowLabel = row.workflowLabelOf(surface.workflowId);
  const membersVisible = batch !== undefined || (surface.surfaceKind === "operation" && queueMemberLines(surface, members, row.membersOf).length > 0);
  const view = rowPresentation(surface, { actions, batch, membersVisible, ...(itemGroup === undefined ? {} : { bandStatus: itemGroup.representative.status }) });
  return { members, actionsOf, actions, workflowLabel, membersVisible, view, title: batch === undefined ? queueRowTitle(surface) : workflowLabel };
}

function QueueRowGroup({ surface, nowIso, ...props }: ComponentPropsWithoutRef<"div"> & { surface: QueueSurfaceWire; nowIso: string }) {
  const name = useQueueRowName(surface, nowIso);
  return <div aria-label={name} {...props} />;
}

function QueueRowOpen({ surface, nowIso, ...props }: ComponentPropsWithoutRef<typeof BareButton> & { surface: QueueSurfaceWire; nowIso: string }) {
  return <CutTitleButton {...props} fullTitle={queueRowTitle(surface)} aria-label={useQueueRowName(surface, nowIso)} />;
}

export function QueueRow(row: QueueRowProps) {
  const derived = deriveRow(row);
  const announcing = useAttentionAnnounce(derived.view.badge.status);
  const { surface, batch, itemGroup, state, handlers } = row;
  const selected = batch !== undefined ? [...batch.members, ...batch.history].some(member => member.runId === state.selectedRunId)
    : itemGroup?.attempts.some((attempt) => String(attempt.runId) === state.selectedRunId) ?? state.selectedRunId === surface.runId;
  return (
    <div className="flex items-start gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pt-[var(--ds-space-snug)] first:pt-[var(--ds-space-cozy)] [[data-index='0']>&]:pt-[var(--ds-space-cozy)]">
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
        <div data-queue-body className="flex min-w-0 flex-col gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pb-[var(--ds-space-cozy)] pt-[var(--ds-space-queue-top)]">
          <RowHeading row={row} derived={derived} />
          <RowDetails row={row} derived={derived} />
        </div>
        <QueueRowFooter row={row} derived={derived} />
      </QueueRowGroup>
    </div>
  );
}
