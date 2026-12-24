import { ArrowRight } from "lucide-react";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsMotion, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { plural } from "../shared/status/format.js";
import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import { CutTitleButton } from "./queue-focus.js";
import { LinkedRunChip, QueueAttemptSelector } from "./queue-chips.js";
import { allMembersKey, groupPhase, memberTarget, memberWord, recordOf, shownMembers, type MembersFold } from "./queue-members-fold-model.js";
import {
  canViewAllMembers, NO_ACTIONS, queueMemberKey, queueMemberLines, queueMemberPresentation, queueMemberRollup, type QueueActionsOf, type QueueMemberLine,
} from "./queue-members-model.js";
import { queueRowTitle, type OperationSurfaceWire, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { QueueButtons } from "./queue-row-actions.js";
import { linkedRunPresentation } from "./queue-row-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

function MemberLine({ line, run, groupWaits, workflowLabel, selectedRunId, selected, onSelect, onSelectRun, actionsOf, onAction }: {
  line: QueueMemberLine;
  run?: QueueSurfaceWire;
  groupWaits: boolean;
  workflowLabel: string;
  selectedRunId?: string;
  selected: boolean;
  onSelect?: () => void;
  onSelectRun: (runId: string) => void;
  actionsOf: QueueActionsOf;
  onAction: QueueHandlers["onAction"];
}) {
  const view = queueMemberPresentation(line, selectedRunId, workflowLabel, run);
  const word = memberWord(line, groupWaits, view.statusLabel);
  const record = recordOf(line);
  const name = view.detail === undefined ? view.title : `${view.title} · ${view.detail}`;
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={record?.record.recordId}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
    className={cn(dsText.meta, dsMotion.fast, "queue-member h-[var(--ds-h-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="max-w-0 px-[var(--ds-space-tight)] py-[var(--ds-space-hair)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <CutTitleButton type="button" fullTitle={view.title} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-description={view.detail} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-sidebar-fg)]", dsFocus)}
        ><Tooltip content={`${name} — ${view.statusAccessibleLabel.toLowerCase()}`} whenCut={view.detail === undefined} align="start" variant="wrap">
          <span className="block truncate">{view.title}</span>
        </Tooltip></CutTitleButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    <MemberStatusCell view={view} word={word} surface={run} actions={run === undefined ? [] : actionsOf(run)} onAction={onAction} />
  </tr>;
}

type MemberView = ReturnType<typeof queueMemberPresentation>;

export function SoloWord({ line }: { line: QueueMemberLine | undefined }) {
  if (line === undefined || recordOf(line)?.filing === undefined) return null;
  const view = queueMemberPresentation(line);
  return <span className={cn("shrink-0 whitespace-nowrap", view.tone)}>{view.statusLabel}</span>;
}

function MemberStatusCell({ view, word, surface, actions, onAction }: {
  view: MemberView; word?: string; surface?: QueueSurfaceWire; actions: readonly ActionDescriptorWire[]; onAction: QueueHandlers["onAction"];
}) {
  const Icon = view.icon;
  return <td className={cn(dsText.meta, "relative w-px whitespace-nowrap px-[var(--ds-space-tight)] py-[var(--ds-space-hair)] text-right", view.tone)}>
    <span className="queue-row-end">
      {word !== undefined && <Tooltip content={view.warning} variant="wrap"><span data-queue-member-word=""
        className="inline-flex items-center justify-end gap-[var(--ds-space-tight)]"><Icon aria-hidden className={view.iconClass} />{word}</span></Tooltip>}
      {surface?.workflowUnavailable === true && <span className="ml-2">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
    </span>
    {surface !== undefined && <QueueButtons name={view.title} surface={surface} actions={actions} onAction={onAction} />}
  </td>;
}

const disclosureLink = cn(
  dsText.meta,
  "inline-flex cursor-pointer items-center gap-[var(--ds-space-tight)]",
  dsFocus,
  dsMotion.fast,
  "text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
);

type ItemLine = Exclude<QueueMemberLine, { kind: "record" }>;
type RecordLine = Extract<QueueMemberLine, { kind: "record" }>;
type RowsProps = Readonly<{ runs: ReadonlyMap<string, QueueSurfaceWire>; actionsOf: QueueActionsOf; groupWaits: boolean; workflowLabel: string; state: QueueViewState; handlers: QueueHandlers }>;

function RecordMemberLine({ line, runs, actionsOf, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: RecordLine }>) {
  const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  const { member } = line;
  const owner = member.kind === "record" ? member.record.runId : member.ownerRunId;
  const run = member.target.runId === owner ? undefined : runs.get(member.target.runId);
  return <MemberLine line={line} run={run} groupWaits={groupWaits} workflowLabel={workflowLabel} selected={selected} onSelectRun={handlers.onSelect}
    actionsOf={actionsOf} onAction={handlers.onAction}
    onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(memberTarget(member))} />;
}

function ItemMemberLine({ line, actionsOf, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: ItemLine }>) {
  const item = line.item;
  const visible = item.attempts.find(attempt => String(attempt.runId) === state.selectedRunId) ?? item.representative;
  const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
  return <>
    <MemberLine line={line} run={visible} groupWaits={groupWaits} workflowLabel={workflowLabel} selectedRunId={state.selectedRunId} selected={selected}
      onSelect={() => handlers.onSelect(String(visible.runId))}
      onSelectRun={handlers.onSelect} actionsOf={actionsOf} onAction={handlers.onAction} />
    {visible.linkedRuns.length > 0 && <tr><td colSpan={2}><div className="flex flex-wrap gap-2 px-3 py-2">
      {visible.linkedRuns.map(link => <LinkedRunChip key={link.runId} view={linkedRunPresentation(link)} onOpen={() => handlers.onOpenLinked?.(link)} />)}
    </div></td></tr>}
  </>;
}

function MemberRows({ ordered, ...rows }: RowsProps & Readonly<{ ordered: readonly QueueMemberLine[] }>) {
  return <>
    {ordered.length === 0 && <tr><td colSpan={2} className={cn(dsText.body, "px-[var(--ds-space-base)] py-[var(--ds-space-cozy)] text-[color:var(--ds-fg-muted)]")}>Members not loaded</td></tr>}
    {ordered.map(line => line.kind === "record" ? <RecordMemberLine key={line.key} line={line} {...rows} /> : <ItemMemberLine key={line.key} line={line} {...rows} />)}
  </>;
}

function MembersFooter({ surface, group, hidden, canOpenRoster, handlers }: Readonly<{
  surface: OperationSurfaceWire | QueueBatch; group: MemberGroup; hidden: number; canOpenRoster: boolean; handlers: QueueHandlers;
}>) {
  const { onToggleWell, onOpenRoster } = handlers;
  const canToggle = onToggleWell !== undefined && (hidden > 0 || group.fold === "all");
  if (group.fold === "folded" || (!canToggle && !canOpenRoster)) return null;
  return <div className="flex h-[var(--ds-h-member-line)] items-center gap-[var(--ds-space-loose)] px-[var(--ds-space-tight)]">
    {canToggle && <BareButton type="button" aria-expanded={group.fold === "all"} className={disclosureLink} onClick={event => {
      event.stopPropagation();
      onToggleWell(allMembersKey(group.key));
    }}>{group.fold === "all" ? "Show fewer" : `Show ${String(hidden)} more`}</BareButton>}
    {canOpenRoster && onOpenRoster !== undefined && <BareButton type="button" className={disclosureLink} onClick={event => {
      event.stopPropagation();
      if (!("kind" in surface)) onOpenRoster(surface.runId);
    }}>
      View full list
      <ArrowRight aria-hidden className={dsIcon.sm} />
    </BareButton>}
  </div>;
}

type MemberGroup = Readonly<{ key: string; fold: MembersFold }>;

function memberSelected(line: QueueMemberLine, state: QueueViewState): boolean {
  const { kept } = state;
  if (kept !== undefined && (line.kind === "record" ? kept.has(line.key) : line.item.attempts.some(attempt => kept.has(String(attempt.runId))))) return true;
  if (line.kind === "record") return state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  return line.item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
}

export function GroupMemberList({
  surface,
  status = dsStatusOf(surface.status),
  group,
  members,
  membersOf,
  actionsOf = NO_ACTIONS,
  state,
  handlers,
  workflowLabelOf,
}: {
  workflowLabelOf: (workflowId: string) => string;
  surface: OperationSurfaceWire | QueueBatch;
  status?: ProposedStatus;
  group: MemberGroup;
  members: readonly QueueSurfaceWire[];
  actionsOf?: QueueActionsOf;
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>;
  state: QueueViewState;
  handlers: QueueHandlers;
}) {
  const ordered = queueMemberLines(surface, members, membersOf);
  const rollup = queueMemberRollup(surface, members, membersOf);
  const batch = "kind" in surface;
  const { works, waits } = groupPhase(dsStatusOf(surface.status), status);
  const shown = shownMembers(ordered, group.fold, works, line => memberSelected(line, state));
  if (group.fold === "folded" && shown.length === 0) return null;
  const runs = new Map([members, ...membersOf?.values() ?? []].flat().map(row => [String(row.runId), row] as const));
  const title = batch ? "Person Lookup" : queueRowTitle(surface);
  const canOpenRoster = !batch && canViewAllMembers(rollup.total) && handlers.onOpenRoster !== undefined;
  return <div data-queue-members={group.fold} className="-ml-4 mt-[var(--ds-space-tight)] flex min-w-0 flex-col border-l border-[color:var(--ds-border)] pl-[11px]">
    {group.fold !== "folded" && ordered.length > 0 && ordered.length < rollup.total && <span className={cn(dsText.meta, "px-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
      {ordered.length} of {plural(rollup.total, "member")} loaded
    </span>}
    <div className={cn("overflow-y-auto", group.fold === "all" && "max-h-[var(--ds-h-member-well-open)]")}>
      <table aria-label={`Members of ${title}`} className="w-full border-collapse text-left">
        <thead className="sr-only"><tr><th scope="col">Name</th><th scope="col">Status</th></tr></thead>
        <tbody>
          <MemberRows ordered={shown} runs={runs} actionsOf={actionsOf} groupWaits={waits} workflowLabel={batch ? title : workflowLabelOf(surface.workflowId)} state={state} handlers={handlers} />
        </tbody>
      </table>
    </div>
    <MembersFooter surface={surface} group={group} hidden={ordered.length - shown.length} canOpenRoster={canOpenRoster} handlers={handlers} />
  </div>;
}
