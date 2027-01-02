import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/class-names.js";
import type { BareButton } from "../../ds/ui.js";
import { dsBorder, dsFocus, dsMotion, dsRadius } from "../../ds/theme/tokens.js";
import { statusText, type ProposedStatus, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { DAMAGED_ENDING, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { allMembersKey, cardTitle, hasDamagedFiling, memberNeed, memberTarget, recordOf, soloMember, type MembersFold } from "./queue-members-fold-model.js";
import {
  NO_ACTIONS, NO_MEMBERS, queueMemberKey, queueMemberRollup, type QueueActionsOf, type QueueMemberLine,
} from "./queue-members-model.js";
import { queueRowStatusName, useAttentionAnnounce, useQueueRowName, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";
import { queueAttemptNumber } from "./queue-items-model.js";
import { CutTitleButton } from "./queue-focus.js";
import { RowMembers, RowProgress, RowText } from "./queue-row-details.js";
import { RowHeading } from "./queue-row-header.js";
import { factsText, rollupLine, rowFacts, rowPresentation, type RowView } from "./queue-row-model.js";
import { cardSentence, STATE_TEXT, type CardRollup, type CardSentence } from "./queue-row-text.js";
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
  readonly selected: boolean;
  readonly solo?: QueueMemberLine;
  readonly damage: string;
  readonly sentence: CardSentence;
  readonly group?: Readonly<{ key: string; fold: MembersFold }>;
  readonly title: string;
  readonly view: RowView;
  readonly attemptContext?: readonly [latest: string, selected: string];
}

function rowSelected({ surface, batch, itemGroup, state }: QueueRowProps, solo: QueueMemberLine | undefined): boolean {
  const { selectedRunId, selectedMember } = state;
  if (batch !== undefined) return [...batch.members, ...batch.history].some(member => member.runId === selectedRunId);
  if (solo?.kind === "record" && selectedMember !== undefined && queueMemberKey(selectedMember) === solo.key) return true;
  if (solo?.kind === "run" && solo.item.attempts.some(attempt => String(attempt.runId) === selectedRunId)) return true;
  return itemGroup?.attempts.some(attempt => String(attempt.runId) === selectedRunId) ?? selectedRunId === surface.runId;
}

const REASONED: ReadonlySet<ProposedStatus> = new Set(["failed", "interrupted", "doneWarnings"]);

function reasonedGroup({ surface, outcome = surface.outcome }: QueueRowProps, view: RowView): boolean {
  if (view.line === "") return false;
  const { status } = view;
  if (outcome !== undefined && outcome.tone !== "success" && ["done", "partial"].includes(surface.status)) return true;
  return REASONED.has(status) && (surface.liveMessage.state === "present" || surface.warnings.state === "present");
}

type RowLine = Readonly<{ line: string; rollup?: CardRollup }>;

const COUNTED: ReadonlySet<ProposedStatus> = new Set(["failed", "interrupted", "parked"]);

function soloLine({ surface, membersOf }: QueueRowProps, members: readonly QueueSurfaceWire[], solo: QueueMemberLine, view: RowView): RowLine {
  const stated = view.memberStatus !== undefined && recordOf(solo)?.filing !== undefined && surface.warnings.state !== "present"
    && !(solo.kind === "record" && solo.needsSaveAnswer);
  const line = stated ? "" : view.line;
  if (surface.surfaceKind !== "operation" || !COUNTED.has(view.status)) return { line };
  const { done } = rollupLine(queueMemberRollup(surface, members, membersOf));
  if (view.status === "parked" || line === "") return { line, rollup: { done, rest: [] } };
  return { line: "", rollup: { done, rest: [line] } };
}

function rowLine(row: QueueRowProps, members: readonly QueueSurfaceWire[], solo: QueueMemberLine | undefined, view: RowView): RowLine {
  const { surface, batch, membersOf } = row;
  const group = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  if (solo !== undefined) return soloLine(row, members, solo, view);
  if (group === undefined) return { line: view.line };
  const counts = queueMemberRollup(group, members, membersOf);
  if (counts.total === 0) return { line: view.line };
  if (batch !== undefined) {
    const save = [...batch.members, ...batch.history].find(member => member.needsSaveAnswer);
    return { line: save?.cardLine ?? "", rollup: rollupLine(counts) };
  }
  const keeps = surface.cardLine !== undefined || view.badge.status === "waiting" || view.badge.status === "parked" || view.badge.paused;
  const { done, rest } = rollupLine(counts);
  const reasoned = !keeps && reasonedGroup(row, view);
  return { line: keeps ? view.line : "", rollup: { done, rest: reasoned ? [...rest, view.line] : rest } };
}

function elsewhereLabel({ surface, batch, state }: QueueRowProps, workflowLabel: string): string | undefined {
  if (surface.workflowUnavailable === true) return UNAVAILABLE_WORKFLOW_LABEL;
  return surface.workflowId === state.panelWorkflowId || batch !== undefined ? undefined : workflowLabel;
}

function rowSentence(row: QueueRowProps, derived: Pick<RowDerived, "view" | "attemptContext">, { line, rollup }: RowLine, workflowLabel: string): CardSentence {
  const { view, attemptContext = [] } = derived;
  const working = view.status === "running" && rollup === undefined ? view.steps?.current ?? STATE_TEXT.running : "";
  const lead = [elsewhereLabel(row, workflowLabel), line === "" ? working : line];
  return cardSentence({ lead: [...attemptContext, ...lead], line: view.line, full: view.full, ...(rollup === undefined ? {} : { rollup }) });
}

function latestAttempt({ itemGroup, membersOf, surface }: QueueRowProps) {
  const latest = itemGroup?.representative;
  if (latest === undefined || latest.runId === surface.runId) return undefined;
  return { surface: latest, need: memberNeed(latest, membersOf?.get(latest.runId) ?? NO_MEMBERS, membersOf) };
}

function attemptLabels({ itemGroup, surface }: QueueRowProps, latest: QueueSurfaceWire | undefined, view: RowView): RowDerived["attemptContext"] {
  if (itemGroup === undefined || latest === undefined) return undefined;
  return [
    `Latest #${queueAttemptNumber(itemGroup, latest.runId)} ${queueRowStatusName(latest, view.badge.status).toLowerCase()}`,
    `Viewing #${queueAttemptNumber(itemGroup, surface.runId)} (${queueRowStatusName(surface, view.status).toLowerCase()})`,
  ];
}

function deriveRow(row: QueueRowProps): RowDerived {
  const { surface, batch } = row;
  const members = row.members ?? NO_MEMBERS;
  const actionsOf = row.actionsOf ?? NO_ACTIONS;
  const actions = batch === undefined ? actionsOf(surface) : [];
  const workflowLabel = row.workflowLabelOf(surface.workflowId);
  const latest = latestAttempt(row);
  const solo = batch === undefined && surface.surfaceKind === "operation" ? soloMember(surface, members, row.membersOf) : undefined;
  const view = rowPresentation(surface, {
    batch,
    facts: batch === undefined ? rowFacts(surface, solo?.kind === "run" ? solo.item.representative : undefined) : [],
    ...(row.outcome === undefined ? {} : { outcome: row.outcome }),
    ...(batch === undefined ? { need: memberNeed(surface, members, row.membersOf) } : {}),
    ...(latest === undefined ? {} : { latest }),
  });
  const title = batch === undefined ? cardTitle(surface, solo, row.state.selectedRunId) : workflowLabel;
  const attemptContext = attemptLabels(row, latest?.surface, view);
  const sentence = rowSentence(row, { view, attemptContext }, rowLine(row, members, solo, view), workflowLabel);
  const damage = hasDamagedFiling(solo) ? DAMAGED_ENDING : "";
  return { members, actionsOf, actions, view, title, solo, damage, attemptContext, sentence, selected: rowSelected(row, solo), group: rowGroup(row, solo) };
}

function rowGroup({ surface, batch, itemGroup, state: { openWells } }: QueueRowProps, solo: QueueMemberLine | undefined): RowDerived["group"] {
  const total = batch?.items.length ?? (surface.surfaceKind === "operation" ? Math.max(surface.memberRollup.total, surface.recordMembers?.members.length ?? 0) : 0);
  if (solo !== undefined || total === 0) return undefined;
  const key = batch?.key ?? itemGroup?.key ?? String(surface.runId);
  return { key, fold: !openWells.has(key) ? "folded" : openWells.has(allMembersKey(key)) ? "all" : "open" };
}

function openRow({ surface, handlers }: QueueRowProps, solo: QueueMemberLine | undefined): void {
  if (solo?.kind === "record" && handlers.onOpenMember !== undefined) handlers.onOpenMember(memberTarget(solo.member, solo.needsSaveAnswer));
  else handlers.onSelect(surface.runId);
}

type RowName = Readonly<{ surface: QueueSurfaceWire; nowIso: string; status?: ProposedStatus; shownTitle: string }>;

function QueueRowGroup({ surface, nowIso, status, shownTitle, ...props }: ComponentPropsWithoutRef<"div"> & RowName) {
  const name = useQueueRowName(surface, nowIso, status, shownTitle);
  return <div aria-label={name} {...props} />;
}

function QueueRowOpen({ surface, nowIso, status, shownTitle, details, ...props }: ComponentPropsWithoutRef<typeof BareButton> & RowName & { details: readonly string[] }) {
  const name = useQueueRowName(surface, nowIso, status, shownTitle);
  return <CutTitleButton fullTitle={shownTitle} details={details} aria-label={name} {...props} />;
}

function selectsText(card: HTMLElement): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && card.contains(selection.anchorNode);
}

function historyLabel({ title, attemptContext }: RowDerived) {
  return attemptContext === undefined ? {} : { "aria-label": [title, ...attemptContext].join(" · ") };
}

export function QueueRow(row: QueueRowProps) {
  const derived = deriveRow(row);
  const announcing = useAttentionAnnounce(derived.view.badge.status);
  const { surface, batch, state } = row;
  const { selected, solo, title } = derived;
  const historyName = historyLabel(derived);
  return (
    <div className="px-[var(--ds-space-cozy)] pb-[var(--ds-space-base)]">
      <QueueRowGroup
        onClick={event => {
          if (event.detail > 1 || selectsText(event.currentTarget)) return;
          if (batch === undefined) openRow(row, solo);
          else row.handlers.onToggleWell?.(derived.group?.key ?? batch.key);
        }}
        role="group"
        surface={surface} nowIso={state.nowIso} status={derived.view.memberStatus} shownTitle={title}
        {...(batch === undefined ? historyName : { "aria-label": `${title} batch — ${statusText(derived.view.badge.status).toLowerCase()}` })}
        data-demo-row-id={batch === undefined ? surface.runId : undefined}
        data-queue-batch-id={batch?.id}
        data-queue-record-id={recordOf(solo)?.record.recordId}
        data-selected={selected ? "" : undefined}
        className={cn(
          "queue-row group relative flex min-w-0 cursor-pointer flex-col overflow-hidden border",
          dsRadius.lg,
          dsMotion.base,
          selected ? dsBorder.loud : cn(dsBorder.base, "hover:border-[color:var(--ds-border-strong)]"),
          announcing && cn(dsMotion.move, "-translate-y-[var(--ds-travel-sm)]"),
        )}
      >
        {batch === undefined && <QueueRowOpen type="button" data-queue-open {...historyName}
          surface={surface} nowIso={state.nowIso} status={derived.view.memberStatus} shownTitle={title}
          details={[derived.damage, derived.sentence.full, factsText(derived.view.facts)].filter(text => text !== "")}
          aria-pressed={selected}
          onClick={event => {
            event.stopPropagation();
            openRow(row, solo);
          }}
          className={cn("pointer-events-none absolute inset-0 rounded-[inherit] [--ds-focus-ring-offset:-2px]", dsFocus)} />}
        <div data-queue-body className="queue-row-body flex min-w-0 flex-col gap-[var(--ds-space-tight)] px-[var(--ds-space-cozy)] py-2.5">
          <RowHeading row={row} derived={derived} />
          <RowText row={row} derived={derived} />
          <RowMembers row={row} derived={derived} />
        </div>
        <RowProgress steps={derived.group === undefined ? derived.view.steps : undefined} />
      </QueueRowGroup>
    </div>
  );
}
