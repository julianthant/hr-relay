import type { ReactNode } from "react";
import { ArrowRight, ChevronDown, ChevronUp } from "lucide-react";
import { BareButton } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsMotion, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { plural } from "../shared/status/format.js";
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
    <div className="flex flex-col overflow-hidden rounded-[var(--ds-radius-sm)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]">
      {header}
      <div
        className={cn(
          "min-h-0 overflow-y-auto",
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
  const Icon = view.icon;
  const record = line.kind === "record" && line.member.kind === "record" ? line.member : undefined;
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={record?.record.recordId}
    title={`${view.title} — ${view.statusAccessibleLabel.toLowerCase()}${record?.filing === undefined ? "" : `, ${FILING_LABELS[record.filing.state].toLowerCase()}`}`}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
    className={cn(dsText.body, dsMotion.fast, "h-[var(--ds-h-queue-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="max-w-0 border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <Icon aria-hidden className={view.iconClass} />
        <CutTitleButton type="button" fullTitle={view.title} title={view.buttonTitle} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-fg)]", dsFocus)}
        >{view.title}</CutTitleButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    <MemberStatusCell view={view} record={record} onOpenMember={onOpenMember} />
  </tr>;
}

type RecordMember = Extract<QueueRecordMember, { kind: "record" }>;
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
function MemberStatusCell({ view, record, onOpenMember }: {
  view: ReturnType<typeof queueMemberPresentation>; record?: RecordMember; onOpenMember?: QueueHandlers["onOpenMember"];
}) {
  const filing = record?.filing;
  const saveLabel = filing?.saveLabel === "Already present" ? undefined : filing?.saveLabel;
  return <td className={cn(dsText.meta, "border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-right",
    filing === undefined ? ["w-px whitespace-nowrap", view.tone] : "w-1/2")}>
    <span className={filing === undefined ? undefined : cn("block", view.tone)} aria-label={saveLabel ?? view.statusAccessibleLabel}>{saveLabel ?? view.statusLabel}</span>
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
    "grid shrink-0 border-t border-[color:var(--ds-border-subtle)] bg-[var(--ds-surface-2)]",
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
      <table aria-label={`Members of ${title}`} className="w-full border-collapse text-left [&_tbody>tr:last-child>td]:border-b-0">
        <thead className="sticky top-0 bg-[var(--ds-surface-2)]">
          <tr className={cn(dsText.meta, "h-[var(--ds-h-queue-member-head)] text-[color:var(--ds-fg-secondary)]")}>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] font-medium">Name</th>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] text-right font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          <MemberRows ordered={ordered} workflowLabel={workflowLabel} state={state} handlers={handlers} />
        </tbody>
      </table>
    </MemberWell>
  );
}
