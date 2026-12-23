import type { ReactNode } from "react";
import { ArrowRight, ChevronDown, ChevronUp } from "lucide-react";
import { BareButton, Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsMotion, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { plural } from "../shared/status/format.js";
import { NEEDS_YOU_STATUSES } from "../shared/status/status-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { CutTitleButton } from "./queue-focus.js";
import { LinkedRunChip, QueueAttemptSelector } from "./queue-chips.js";
import { canViewAllMembers, queueMemberKey, queueMemberLines, queueMemberPresentation, queueMemberRollup, type QueueMemberLine } from "./queue-members-model.js";
import { queueRowTitle, type OperationSurfaceWire, type QueueSurfaceWire } from "./queue-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { linkedRunPresentation } from "./queue-row-model.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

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
    <div className="flex flex-col">
      {header}
      <div
        className={cn(
          "-mx-2 min-h-0 overflow-y-auto px-2",
          open ? "max-h-[var(--ds-h-queue-member-well-open)]" : "max-h-[var(--ds-h-queue-member-well)]",
        )}
      >
        {children}
      </div>
      {footer}
    </div>
  );
}

function MemberLine({ line, workflowLabel, selectedRunId, selected, onSelect, onSelectRun, onOpenMember }: {
  line: QueueMemberLine;
  workflowLabel: string;
  selectedRunId?: string;
  selected: boolean;
  onSelect?: () => void;
  onSelectRun: (runId: string) => void;
  onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const view = queueMemberPresentation(line, selectedRunId, workflowLabel);
  const record = line.kind === "record" && line.member.kind === "record" ? line.member : undefined;
  return <TR data-demo-row-id={view.key}
    data-queue-record-id={record?.record.recordId}
    title={`${view.title} — ${view.statusAccessibleLabel.toLowerCase()}`}
    interactive selected={selected}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
  >
    <TD className="max-w-0 py-1">
      <div className="flex min-h-6 min-w-0 items-center gap-[var(--ds-space-snug)]">
        <CutTitleButton type="button" fullTitle={view.title} title={view.buttonTitle} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left font-medium text-[color:var(--ds-fg)]", dsFocus)}
        >{view.title}</CutTitleButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </TD>
    <MemberStatusCell view={view} record={record} onOpenMember={onOpenMember} />
  </TR>;
}

type RecordMember = Extract<QueueRecordMember, { kind: "record" }>;
type MemberView = ReturnType<typeof queueMemberPresentation>;

function MemberStatusCell({ view, record, onOpenMember }: {
  view: MemberView; record?: RecordMember; onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const Icon = view.icon;
  return <TD className="w-px py-1 whitespace-nowrap">
    <span className={cn("ds-table-status h-6", view.tone)}><Icon aria-hidden className={view.iconClass} />
      {record?.filing === undefined || onOpenMember === undefined
        ? <span aria-label={view.statusAccessibleLabel}>{view.statusLabel}</span>
        : <FilingStatus view={view} record={record} filing={record.filing} onOpenMember={onOpenMember} />}
      {view.native?.surface.workflowUnavailable === true && <span>{UNAVAILABLE_WORKFLOW_LABEL}</span>}
    </span>
  </TD>;
}

function FilingStatus({ view, record, filing, onOpenMember }: {
  view: MemberView; record: RecordMember; filing: NonNullable<RecordMember["filing"]>; onOpenMember: NonNullable<QueueHandlers["onOpenMember"]>;
}) {
  const destination = `Open OnBase attempt ${filing.current.attempt} in Logs`;
  const open = (event: React.MouseEvent) => {
    event.stopPropagation();
    onOpenMember({ ...record, target: filing.current });
  };
  const trouble = NEEDS_YOU_STATUSES.includes(view.status);
  return <BareButton type="button" className={cn("underline-offset-2", trouble ? "underline" : "hover:underline", view.tone, dsFocus)}
    title={destination} aria-label={`${view.statusLabel} for ${record.title}. ${destination}`} onClick={open}>{view.statusLabel}</BareButton>;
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
type RowsProps = Readonly<{ workflowLabel: string; state: QueueViewState; handlers: QueueHandlers }>;

function RecordMemberLine({ line, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: RecordLine }>) {
  const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
  return <MemberLine line={line} workflowLabel={workflowLabel} selected={selected} onSelectRun={handlers.onSelect}
    onOpenMember={handlers.onOpenMember}
    onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(line.member)} />;
}

function ItemMemberLine({ line, workflowLabel, state, handlers }: RowsProps & Readonly<{ line: ItemLine }>) {
  const item = line.item;
  const visible = item.attempts.find(attempt => String(attempt.runId) === state.selectedRunId) ?? item.representative;
  const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
  return <>
    <MemberLine line={line} workflowLabel={workflowLabel} selectedRunId={state.selectedRunId} selected={selected}
      onSelect={() => handlers.onSelect(String(visible.runId))}
      onSelectRun={handlers.onSelect} />
    {visible.linkedRuns.length > 0 && <TR><TD colSpan={2}><div className="flex flex-wrap gap-2">
      {visible.linkedRuns.map(link => <LinkedRunChip key={link.runId} view={linkedRunPresentation(link)} onOpen={() => handlers.onOpenLinked?.(link)} />)}
    </div></TD></TR>}
  </>;
}

function MemberRows({ ordered, ...rows }: RowsProps & Readonly<{ ordered: readonly QueueMemberLine[] }>) {
  return <>
    {ordered.length === 0 && <TR><TD colSpan={2} tone="quiet">Members not loaded</TD></TR>}
    {ordered.map(line => line.kind === "record" ? <RecordMemberLine key={line.key} line={line} {...rows} /> : <ItemMemberLine key={line.key} line={line} {...rows} />)}
  </>;
}

function WellHeader({ batch, loaded, total }: Readonly<{ batch: boolean; loaded: number; total: number }>) {
  const partial = loaded > 0 && loaded < total;
  if (!batch && !partial) return null;
  return <div className={cn(dsText.meta, "flex flex-wrap items-center gap-[var(--ds-space-base)] border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
    {batch && <span>{plural(total, "person", "people")} on this day</span>}
    {!batch && partial && <span>
      {loaded} of {plural(total, "member")} loaded
    </span>}
  </div>;
}

function WellFooter({ surface, itemKey, wellOpen, canExpand, canOpenRoster, handlers }: Readonly<{
  surface: OperationSurfaceWire | QueueBatch; itemKey: string; wellOpen: boolean; canExpand: boolean; canOpenRoster: boolean; handlers: QueueHandlers;
}>) {
  const { onToggleWell, onOpenRoster } = handlers;
  const canToggle = canExpand && onToggleWell !== undefined;
  if (!canToggle && !canOpenRoster) return null;
  return <div className={cn(
    "grid shrink-0 border-t border-[color:var(--ds-border-subtle)]",
    canExpand && canOpenRoster ? "grid-cols-2" : "grid-cols-1",
    "[&>button]:h-[var(--ds-h-member-line)] [&>button]:w-full [&>button]:justify-center",
    "[&>button+button]:border-l [&>button+button]:border-[color:var(--ds-border-subtle)]",
  )}>
    {canToggle && <BareButton type="button" aria-expanded={wellOpen} className={disclosureLink} onClick={event => {
      event.stopPropagation();
      onToggleWell(itemKey);
    }}>
      {wellOpen ? <ChevronUp aria-hidden className={dsIcon.sm} /> : <ChevronDown aria-hidden className={dsIcon.sm} />}
      {wellOpen ? "Collapse" : "Expand"}
    </BareButton>}
    {canOpenRoster && onOpenRoster !== undefined && <BareButton type="button" className={disclosureLink} onClick={event => {
      event.stopPropagation();
      if (!("kind" in surface)) onOpenRoster(surface.runId);
    }}>
      <ArrowRight aria-hidden className={dsIcon.sm} />
      View full list
    </BareButton>}
  </div>;
}

export function GroupMemberList({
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
  const ordered = queueMemberLines(surface, members, membersOf);
  const rollup = queueMemberRollup(surface, members, membersOf);
  const wellOpen = state.openWells.has(itemKey);
  const canExpand = ordered.length > MEMBER_WELL_LINES;
  const batch = "kind" in surface;
  const title = "kind" in surface ? "Person Lookup" : queueRowTitle(surface);
  const workflowLabel = "kind" in surface ? title : workflowLabelOf(surface.workflowId);
  const canOpenRoster = !batch && canViewAllMembers(rollup.total) && handlers.onOpenRoster !== undefined;
  return (
    <MemberWell
      open={wellOpen && canExpand}
      header={<WellHeader batch={batch} loaded={ordered.length} total={rollup.total} />}
      footer={<WellFooter surface={surface} itemKey={itemKey} wellOpen={wellOpen} canExpand={canExpand} canOpenRoster={canOpenRoster} handlers={handlers} />}
    >
      <Table label={`Members of ${title}`} on="panel" density="tight">
        <THead><TR><TH>Name</TH><TH>Status</TH></TR></THead>
        <TBody><MemberRows ordered={ordered} workflowLabel={workflowLabel} state={state} handlers={handlers} /></TBody>
      </Table>
    </MemberWell>
  );
}
