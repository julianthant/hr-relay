import type { MouseEvent } from "react";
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
import { QueueAttemptSelector, RunLinks } from "./queue-chips.js";
import { memberAttempt } from "./queue-items-model.js";
import { allMembersKey, groupPhase, hasDamagedFiling, memberFactLabel, memberRun, memberTarget, memberWord, recordOf, shownMembers, type MembersFold } from "./queue-members-fold-model.js";
import {
  canViewAllMembers, NO_ACTIONS, queueMemberKey, queueMemberLines, queueMemberPresentation, queueMemberRollup, type QueueActionsOf, type QueueMemberLine,
} from "./queue-members-model.js";
import { queueRowTitle, type OperationSurfaceWire, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { QueueButtons } from "./queue-row-actions.js";
import { linkedRunLinks, rowFacts, type RunLink } from "./queue-row-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

function MemberLine({ line, view, run, needsSaveAnswer, factColumn, groupWaits, selected, links, onSelect, actionsOf, handlers }: {
  line: QueueMemberLine;
  view: MemberView;
  run?: QueueSurfaceWire;
  needsSaveAnswer?: boolean;
  factColumn: boolean;
  groupWaits: boolean;
  selected: boolean;
  links: readonly RunLink[];
  onSelect?: () => void;
  actionsOf: QueueActionsOf;
  handlers: QueueHandlers;
}) {
  const select = (event: MouseEvent) => {
    event.stopPropagation();
    onSelect?.();
  };
  const word = needsSaveAnswer ? view.statusLabel : memberWord(line, groupWaits, view.statusLabel);
  const record = recordOf(line);
  const [fact] = rowFacts(run);
  const name = view.detail === undefined ? view.title : `${view.title} · ${view.detail}`;
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={record?.record.recordId}
    onClick={onSelect === undefined ? undefined : select}
    className={cn(dsText.meta, dsMotion.fast, "queue-member h-[var(--ds-h-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="w-full max-w-0 py-[var(--ds-space-hair)] pl-9 pr-[var(--ds-space-tight)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <CutTitleButton type="button" fullTitle={view.title} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-description={view.detail} aria-pressed={selected} onClick={select}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-sidebar-fg)]", dsFocus)}
        ><Tooltip content={`${name} — ${view.statusAccessibleLabel.toLowerCase()}`} whenCut={view.detail === undefined} align="start" variant="wrap">
          <span className="block truncate">{view.title}</span>
        </Tooltip></CutTitleButton>
        <RunLinks links={links} />
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={handlers.onSelect} />}
      </div>
      {record?.skipReason && <span className="block text-ui-muted">{record.skipReason}</span>}
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    {factColumn && <td data-queue-member-fact className="whitespace-nowrap px-[var(--ds-space-tight)] py-[var(--ds-space-hair)] tabular-nums text-[color:var(--ds-fg-muted)]"
      onClick={event => event.stopPropagation()}><span className="cursor-text select-text">{fact?.value}</span></td>}
    <MemberStatusCell view={view} word={word} surface={run} needsSaveAnswer={needsSaveAnswer} actions={run === undefined ? [] : actionsOf(run)} onAction={handlers.onAction} />
  </tr>;
}

type MemberView = ReturnType<typeof queueMemberPresentation>;

export function SoloWord({ line }: { line: QueueMemberLine | undefined }) {
  if (line?.kind !== "record" || line.needsSaveAnswer || recordOf(line)?.filing === undefined) return null;
  const view = queueMemberPresentation(line);
  return <span className={cn("shrink-0 whitespace-nowrap", view.tone)}>{view.statusLabel}</span>;
}

function MemberStatusCell({ view, word, surface, needsSaveAnswer, actions, onAction }: {
  view: MemberView; word?: string; surface?: QueueSurfaceWire; needsSaveAnswer?: boolean; actions: readonly ActionDescriptorWire[]; onAction: QueueHandlers["onAction"];
}) {
  const Icon = view.icon;
  const ordinary = view.warning === undefined && !needsSaveAnswer;
  return <td className={cn(dsText.meta, "relative w-px whitespace-nowrap py-[var(--ds-space-hair)] pl-[var(--ds-space-tight)] pr-[var(--ds-space-cozy)] text-right", view.tone)}>
    <span className="queue-row-end">
      {word !== undefined && <Tooltip content={view.warning} variant="wrap"><span data-queue-member-word=""
        data-done={(ordinary && dsStatusOf(view.status) === "verifiedDone") || undefined} data-cancelled={(ordinary && view.status === "cancelled") || undefined}
        className="inline-flex items-center justify-end gap-[var(--ds-space-tight)]">{view.preview
          ? <span aria-hidden className="size-1.5 rounded-full bg-current" /> : <Icon aria-hidden className={view.iconClass} />}{word}</span></Tooltip>}
      {surface?.workflowUnavailable === true && <span className="ml-2">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
    </span>
    {surface !== undefined && <QueueButtons name={view.title} surface={surface} actions={actions} onAction={onAction} />}
  </td>;
}

const disclosureLink = cn(
  dsText.meta, dsFocus, dsMotion.fast,
  "inline-flex cursor-pointer items-center gap-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
);

const NO_LINKS: readonly RunLink[] = [];
type ItemLine = Exclude<QueueMemberLine, { kind: "record" }>;
type RecordLine = Extract<QueueMemberLine, { kind: "record" }>;
type RowsProps = Readonly<{ runs: ReadonlyMap<string, QueueSurfaceWire>; actionsOf: QueueActionsOf; factColumn: boolean;
  groupWaits: boolean; workflowLabel: string; state: QueueViewState; handlers: QueueHandlers }>;

function RecordMemberLine({ line, runs, actionsOf, factColumn, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: RecordLine }>) {
  const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  const run = memberRun(line, runs);
  return <MemberLine line={line} view={queueMemberPresentation(line, undefined, workflowLabel, run)} run={run}
    needsSaveAnswer={line.needsSaveAnswer} factColumn={factColumn} groupWaits={groupWaits}
    selected={selected} links={NO_LINKS} actionsOf={hasDamagedFiling(line) ? NO_ACTIONS : actionsOf} handlers={handlers}
    onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(memberTarget(line.member, line.needsSaveAnswer))} />;
}

function ItemMemberLine({ line, actionsOf, factColumn, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: ItemLine }>) {
  const item = line.item;
  const visible = memberAttempt(item, state.selectedRunId);
  const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
  const view = queueMemberPresentation(line, state.selectedRunId, workflowLabel, visible);
  return <MemberLine line={line} view={view} run={visible} needsSaveAnswer={visible.needsSaveAnswer} factColumn={factColumn} groupWaits={groupWaits}
    selected={selected} actionsOf={actionsOf} handlers={handlers}
    onSelect={() => handlers.onSelect(String(visible.runId))} links={linkedRunLinks(visible.linkedRuns, handlers.onOpenLinked)} />;
}

function MemberRows({ ordered, ...rows }: RowsProps & Readonly<{ ordered: readonly QueueMemberLine[] }>) {
  return <>
    {ordered.length === 0 && <tr><td colSpan={3} className={cn(dsText.body, "px-[var(--ds-space-base)] py-[var(--ds-space-cozy)] text-[color:var(--ds-fg-muted)]")}>Members not loaded</td></tr>}
    {ordered.map(line => line.kind === "record" ? <RecordMemberLine key={line.key} line={line} {...rows} /> : <ItemMemberLine key={line.key} line={line} {...rows} />)}
  </>;
}

function MembersFooter({ surface, group, hidden, canOpenRoster, handlers }: Readonly<{
  surface: OperationSurfaceWire | QueueBatch; group: MemberGroup; hidden: number; canOpenRoster: boolean; handlers: QueueHandlers;
}>) {
  const { onToggleWell, onOpenRoster } = handlers;
  const canToggle = onToggleWell !== undefined && (hidden > 0 || group.fold === "all");
  if (group.fold === "folded" || (!canToggle && !canOpenRoster)) return null;
  return <div className="flex h-[var(--ds-h-member-line)] items-center gap-[var(--ds-space-loose)] pl-9 pr-[var(--ds-space-cozy)]">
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

function LoadedNote({ loaded, total }: Readonly<{ loaded: number; total: number }>) {
  if (loaded === 0 || loaded >= total) return null;
  return <span className={cn(dsText.meta, "pl-9 pr-[var(--ds-space-cozy)] text-[color:var(--ds-fg-muted)]")}>{loaded} of {plural(total, "member")} loaded</span>;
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
  const factLabel = memberFactLabel(shown, runs, state.selectedRunId);
  const title = batch ? "Person Lookup" : queueRowTitle(surface);
  const rows = { runs, actionsOf, factColumn: factLabel !== undefined, groupWaits: waits, workflowLabel: batch ? title : workflowLabelOf(surface.workflowId), state, handlers };
  const canOpenRoster = !batch && canViewAllMembers(rollup.total) && handlers.onOpenRoster !== undefined;
  return <div data-queue-members={group.fold} className="-mx-[var(--ds-space-cozy)] -mb-1.5 flex min-w-0 flex-col">
    {group.fold !== "folded" && <LoadedNote loaded={ordered.length} total={rollup.total} />}
    <div className={cn("overflow-y-auto", group.fold === "all" && "max-h-[var(--ds-h-member-well-open)]")}>
      <table aria-label={`Members of ${title}`} className="w-full border-collapse text-left">
        <thead className="sr-only"><tr><th scope="col">Name</th>{factLabel !== undefined && <th scope="col">{factLabel}</th>}<th scope="col">Status</th></tr></thead>
        <tbody>
          <MemberRows ordered={shown} {...rows} />
        </tbody>
      </table>
    </div>
    <MembersFooter surface={surface} group={group} hidden={ordered.length - shown.length} canOpenRoster={canOpenRoster} handlers={handlers} />
  </div>;
}
