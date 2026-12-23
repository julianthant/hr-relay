import { ArrowRight } from "lucide-react";
import { BareButton } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsMotion, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { plural } from "../shared/status/format.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { CutTitleButton } from "./queue-focus.js";
import { LinkedRunChip, QueueAttemptSelector } from "./queue-chips.js";
import {
  allMembersKey, canViewAllMembers, memberWord, queueMemberKey, queueMemberLines, queueMemberPresentation, queueMemberRollup, recordOf, shownMembers,
  type MembersFold, type QueueMemberLine, type RecordMember,
} from "./queue-members-model.js";
import { queueRowTitle, type OperationSurfaceWire, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { linkedRunPresentation } from "./queue-row-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

function MemberLine({ line, groupWaits, workflowLabel, selectedRunId, selected, onSelect, onSelectRun, onOpenMember }: {
  line: QueueMemberLine;
  groupWaits: boolean;
  workflowLabel: string;
  selectedRunId?: string;
  selected: boolean;
  onSelect?: () => void;
  onSelectRun: (runId: string) => void;
  onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const view = queueMemberPresentation(line, selectedRunId, workflowLabel);
  const word = memberWord(line, groupWaits, view.statusLabel);
  const record = recordOf(line);
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={record?.record.recordId}
    title={`${view.title} — ${view.statusAccessibleLabel.toLowerCase()}${record?.filing === undefined ? "" : `, ${FILING_LABELS[record.filing.state].toLowerCase()}`}`}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
    className={cn(dsText.meta, dsMotion.fast, "h-[var(--ds-h-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="max-w-0 px-[var(--ds-space-tight)] py-[var(--ds-space-hair)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <CutTitleButton type="button" fullTitle={view.title} title={view.buttonTitle} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-sidebar-fg)]", dsFocus)}
        >{view.title}</CutTitleButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    <MemberStatusCell view={view} word={word} record={record} onOpenMember={onOpenMember} />
  </tr>;
}

type FilingState = NonNullable<RecordMember["filing"]>["state"];
const FILING_LABELS: Record<FilingState, string> = {
  queued: "OnBase queued", filing: "Filing to OnBase", "retry-queued": "OnBase retry queued", retrying: "Retrying OnBase",
  failed: "OnBase filing failed", review: "OnBase needs review", verification: "OnBase Import needs verification",
  cancelled: "OnBase filing stopped", filed: "Filed to OnBase", "filed-after-stop": "Filed to OnBase · Stopped", previewed: "OnBase previewed",
};
const FILING_TONES: Record<FilingState, string> = {
  queued: "text-ui-info", filing: "text-ui-info", "retry-queued": "text-ui-info", retrying: "text-ui-info",
  failed: "text-ui-danger", review: "text-ui-warning", verification: "text-ui-warning", cancelled: "text-ui-warning",
  filed: "text-ui-muted", "filed-after-stop": "text-ui-muted", previewed: "text-ui-muted",
};

function savedLabel(record: RecordMember | undefined): string | undefined {
  return record?.filing?.saveLabel === "Already present" ? undefined : record?.filing?.saveLabel;
}

export function SoloFiling({ record, onOpenMember }: { record: RecordMember | undefined; onOpenMember: QueueHandlers["onOpenMember"] }) {
  if (record?.filing === undefined) return null;
  const saved = savedLabel(record);
  return <span data-queue-solo-filing className="flex shrink-0 items-center gap-[var(--ds-space-tight)]">
    {saved !== undefined && <span>{saved} ·</span>}
    <FilingStatus record={record} filing={record.filing} onOpenMember={onOpenMember} />
  </span>;
}

function MemberStatusCell({ view, word, record, onOpenMember }: {
  view: ReturnType<typeof queueMemberPresentation>; word?: string; record?: RecordMember; onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const Icon = view.icon;
  const filing = record?.filing;
  const saveLabel = savedLabel(record);
  return <td className={cn(dsText.meta, "px-[var(--ds-space-tight)] py-[var(--ds-space-hair)] text-right",
    filing === undefined ? ["w-px whitespace-nowrap", view.tone] : "w-1/2")}>
    {(word ?? saveLabel) !== undefined && <span data-queue-member-word title={view.warning} className={cn("inline-flex items-center justify-end gap-[var(--ds-space-tight)]", view.tone)}>
      {word !== undefined && <Icon aria-hidden className={view.iconClass} />}{saveLabel ?? word}
    </span>}
    {record !== undefined && filing !== undefined && <FilingStatus record={record} filing={filing} onOpenMember={onOpenMember} />}
    {view.native?.surface.workflowUnavailable === true && <span className="ml-2">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
  </td>;
}

function FilingStatus({ record, filing, onOpenMember }: {
  record: RecordMember; filing: NonNullable<RecordMember["filing"]>; onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const label = FILING_LABELS[filing.state];
  const open = (event: React.MouseEvent) => {
    event.stopPropagation();
    onOpenMember?.({ ...record, target: filing.current });
  };
  return <BareButton type="button" className={cn("text-right underline underline-offset-2", FILING_TONES[filing.state], dsFocus)}
    aria-label={`${label} for ${record.title}. Open OnBase attempt ${filing.current.attempt} in Logs`}
    disabled={onOpenMember === undefined} onClick={open}>{label}</BareButton>;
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
type RowsProps = Readonly<{ groupWaits: boolean; workflowLabel: string; state: QueueViewState; handlers: QueueHandlers }>;

function RecordMemberLine({ line, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: RecordLine }>) {
  const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  return <MemberLine line={line} groupWaits={groupWaits} workflowLabel={workflowLabel} selected={selected} onSelectRun={handlers.onSelect}
    onOpenMember={handlers.onOpenMember}
    onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(line.member)} />;
}

function ItemMemberLine({ line, groupWaits, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: ItemLine }>) {
  const item = line.item;
  const visible = item.attempts.find(attempt => String(attempt.runId) === state.selectedRunId) ?? item.representative;
  const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
  return <>
    <MemberLine line={line} groupWaits={groupWaits} workflowLabel={workflowLabel} selectedRunId={state.selectedRunId} selected={selected}
      onSelect={() => handlers.onSelect(String(visible.runId))}
      onSelectRun={handlers.onSelect} />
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
  if (line.kind === "record") return state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  return line.item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
}

export function GroupMemberList({
  surface,
  group,
  members,
  membersOf,
  state,
  handlers,
  workflowLabelOf,
}: {
  workflowLabelOf: (workflowId: string) => string;
  surface: OperationSurfaceWire | QueueBatch;
  group: MemberGroup;
  members: readonly QueueSurfaceWire[];
  membersOf?: ReadonlyMap<string, readonly QueueSurfaceWire[]>;
  state: QueueViewState;
  handlers: QueueHandlers;
}) {
  const ordered = queueMemberLines(surface, members, membersOf);
  const rollup = queueMemberRollup(surface, members, membersOf);
  const batch = "kind" in surface;
  const status = dsStatusOf(surface.status);
  const shown = shownMembers(ordered, group.fold, status === "running" || status === "cancelling", line => memberSelected(line, state));
  if (group.fold === "folded" && shown.length === 0) return null;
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
          <MemberRows ordered={shown} groupWaits={status === "queued"} workflowLabel={batch ? title : workflowLabelOf(surface.workflowId)} state={state} handlers={handlers} />
        </tbody>
      </table>
    </div>
    <MembersFooter surface={surface} group={group} hidden={ordered.length - shown.length} canOpenRoster={canOpenRoster} handlers={handlers} />
  </div>;
}
