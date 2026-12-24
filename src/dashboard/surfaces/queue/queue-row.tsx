import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/class-names.js";
import type { BareButton } from "../../ds/ui.js";
import { dsBorder, dsFocus, dsMotion, dsRadius, dsSurface } from "../../ds/theme/tokens.js";
import { statusText, type ProposedStatus, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { allMembersKey, memberNeed, memberTarget, recordOf, soloMember, type MembersFold } from "./queue-members-fold-model.js";
import {
  NO_ACTIONS, NO_MEMBERS, queueMemberKey, queueMemberPresentation, queueMemberRollup, type QueueActionsOf, type QueueMemberLine,
} from "./queue-members-model.js";
import { queueRowTitle, useAttentionAnnounce, useQueueRowName, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import { CutTitleButton } from "./queue-focus.js";
import { RowLinks, RowMembers, RowProgress } from "./queue-row-details.js";
import { QueueRowFooter } from "./queue-row-footer.js";
import { RowFacts, RowHeading } from "./queue-row-header.js";
import { rollupLine, rowFacts, rowPresentation, type RowView } from "./queue-row-model.js";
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
  readonly selected: boolean;
  readonly solo?: QueueMemberLine;
  readonly line: string;
  readonly rollup?: ReturnType<typeof rollupLine>;
  readonly group?: Readonly<{ key: string; fold: MembersFold }>;
  readonly title: string;
  readonly view: RowView;
}

function rowSelected({ surface, batch, itemGroup, state }: QueueRowProps, solo: QueueMemberLine | undefined): boolean {
  const { selectedRunId, selectedMember } = state;
  if (batch !== undefined) return [...batch.members, ...batch.history].some(member => member.runId === selectedRunId);
  if (solo?.kind === "record" && selectedMember !== undefined && queueMemberKey(selectedMember) === solo.key) return true;
  if (solo?.kind === "run" && solo.item.attempts.some(attempt => String(attempt.runId) === selectedRunId)) return true;
  return itemGroup?.attempts.some(attempt => String(attempt.runId) === selectedRunId) ?? selectedRunId === surface.runId;
}

const REASONED: ReadonlySet<ProposedStatus> = new Set(["failed", "interrupted", "doneWarnings"]);

function reasonedGroup({ surface, batch, outcome = surface.outcome }: QueueRowProps, view: RowView): boolean {
  if (batch !== undefined || view.line === "") return false;
  const { status } = view.badge;
  if (outcome !== undefined && outcome.tone !== "success" && ["done", "partial"].includes(surface.status)) return true;
  return REASONED.has(status) && (surface.liveMessage.state === "present" || surface.warnings.state === "present");
}

const COUNTED: ReadonlySet<ProposedStatus> = new Set(["failed", "interrupted", "parked"]);

function soloLine({ surface, membersOf }: QueueRowProps, members: readonly QueueSurfaceWire[], solo: QueueMemberLine, view: RowView): Pick<RowDerived, "line" | "rollup"> {
  const stated = view.memberStatus !== undefined && recordOf(solo)?.filing !== undefined && surface.warnings.state !== "present";
  const line = stated ? "" : view.line;
  if (surface.surfaceKind !== "operation" || !COUNTED.has(view.status)) return { line };
  const { done } = rollupLine(queueMemberRollup(surface, members, membersOf));
  if (view.status === "parked" || line === "") return { line, rollup: { done, rest: [] } };
  return { line: "", rollup: { done, rest: [line] } };
}

function rowLine(row: QueueRowProps, members: readonly QueueSurfaceWire[], solo: QueueMemberLine | undefined, view: RowView): Pick<RowDerived, "line" | "rollup"> {
  const { surface, batch, membersOf } = row;
  const group = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  if (solo !== undefined) return soloLine(row, members, solo, view);
  if (group === undefined) return { line: view.line };
  const counts = queueMemberRollup(group, members, membersOf);
  if (counts.total === 0) return { line: view.line };
  const keeps = view.badge.status === "waiting" || view.badge.status === "parked" || view.badge.pauseControl?.state === "paused";
  const { done, rest } = rollupLine(counts);
  const reasoned = !keeps && reasonedGroup(row, view);
  return { line: keeps ? view.line : "", rollup: { done, rest: reasoned ? [...rest, view.line] : rest } };
}

function deriveRow(row: QueueRowProps): RowDerived {
  const { surface, batch, itemGroup } = row;
  const members = row.members ?? NO_MEMBERS;
  const actionsOf = row.actionsOf ?? NO_ACTIONS;
  const actions = batch === undefined ? actionsOf(surface) : [];
  const workflowLabel = row.workflowLabelOf(surface.workflowId);
  const solo = batch === undefined && surface.surfaceKind === "operation" ? soloMember(surface, members, row.membersOf) : undefined;
  const view = rowPresentation(surface, {
    actions,
    batch,
    facts: batch === undefined ? rowFacts(surface, solo?.kind === "run" ? solo.item.representative : undefined) : [],
    ...(row.outcome === undefined ? {} : { outcome: row.outcome }),
    ...(batch === undefined ? { need: memberNeed(surface, members, row.membersOf) } : {}),
    ...(itemGroup === undefined ? {} : { bandStatus: itemGroup.representative.status }),
  });
  const title = solo !== undefined ? queueMemberPresentation(solo, row.state.selectedRunId, workflowLabel).title : batch === undefined ? queueRowTitle(surface) : workflowLabel;
  return { members, actionsOf, actions, workflowLabel, view, title, solo, selected: rowSelected(row, solo), ...rowLine(row, members, solo, view), group: rowGroup(row, solo) };
}

function rowGroup({ surface, batch, itemGroup, state: { openWells } }: QueueRowProps, solo: QueueMemberLine | undefined): RowDerived["group"] {
  const total = batch?.items.length ?? (surface.surfaceKind === "operation" ? Math.max(surface.memberRollup.total, surface.recordMembers?.members.length ?? 0) : 0);
  if (solo !== undefined || total === 0) return undefined;
  const key = batch?.key ?? itemGroup?.key ?? String(surface.runId);
  return { key, fold: !openWells.has(key) ? "folded" : openWells.has(allMembersKey(key)) ? "all" : "open" };
}

function openRow({ surface, handlers }: QueueRowProps, solo: QueueMemberLine | undefined): void {
  if (solo?.kind === "record" && handlers.onOpenMember !== undefined) handlers.onOpenMember(memberTarget(solo.member));
  else handlers.onSelect(surface.runId);
}

type RowName = Readonly<{ surface: QueueSurfaceWire; nowIso: string; status?: ProposedStatus; shownTitle: string }>;

function QueueRowGroup({ surface, nowIso, status, shownTitle, ...props }: ComponentPropsWithoutRef<"div"> & RowName) {
  const name = useQueueRowName(surface, nowIso, status, shownTitle);
  return <div aria-label={name} {...props} />;
}

function QueueRowOpen({ surface, nowIso, status, shownTitle, ...props }: ComponentPropsWithoutRef<typeof BareButton> & RowName) {
  return <CutTitleButton {...props} fullTitle={shownTitle} aria-label={useQueueRowName(surface, nowIso, status, shownTitle)} />;
}

function selectsText(card: HTMLElement): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && card.contains(selection.anchorNode);
}

export function QueueRow(row: QueueRowProps) {
  const derived = deriveRow(row);
  const announcing = useAttentionAnnounce(derived.view.badge.status);
  const { surface, batch, state } = row;
  const { selected, solo } = derived;
  return (
    <div className="px-[var(--ds-space-cozy)] pb-[var(--ds-space-base)]">
      <QueueRowGroup
        onClick={event => {
          if (event.detail > 1 || selectsText(event.currentTarget)) return;
          if (batch === undefined) openRow(row, solo);
          else row.handlers.onToggleWell?.(derived.group?.key ?? batch.key);
        }}
        role="group"
        surface={surface} nowIso={state.nowIso} status={derived.view.memberStatus} shownTitle={derived.title}
        {...(batch === undefined ? {} : { "aria-label": `${derived.title} batch — ${statusText(derived.view.badge.status).toLowerCase()}` })}
        data-demo-row-id={batch === undefined ? surface.runId : undefined}
        data-queue-batch-id={batch?.id}
        data-queue-record-id={recordOf(solo)?.record.recordId}
        data-selected={selected ? "" : undefined}
        className={cn(
          "queue-row group relative flex min-w-0 cursor-pointer flex-col overflow-hidden border",
          dsRadius.lg,
          dsMotion.base,
          dsSurface.card,
          selected ? dsBorder.loud : cn(dsBorder.base, "hover:border-[color:var(--ds-border-strong)]"),
          announcing && cn(dsMotion.move, "-translate-y-[var(--ds-travel-sm)]"),
        )}
      >
        {batch === undefined && <QueueRowOpen type="button" data-queue-open
          surface={surface} nowIso={state.nowIso} status={derived.view.memberStatus} shownTitle={derived.title}
          aria-pressed={selected}
          onClick={event => {
            event.stopPropagation();
            openRow(row, solo);
          }}
          className={cn("pointer-events-none absolute inset-0 rounded-[inherit] [--ds-focus-ring-offset:-2px]", dsFocus)} />}
        <div data-queue-body className="flex min-w-0 flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]">
          <div className="flex min-w-0 flex-col gap-[var(--ds-space-hair)]">
            <RowHeading row={row} derived={derived} />
            <RowFacts facts={derived.view.facts} />
          </div>
          <RowProgress row={row} derived={derived} />
          <RowLinks row={row} derived={derived} />
          <RowMembers row={row} derived={derived} />
        </div>
        <QueueRowFooter row={row} derived={derived} />
      </QueueRowGroup>
    </div>
  );
}
