import { Fragment, type ReactNode } from "react";
import { ArrowRight, ChevronDown, ChevronUp, Pause } from "lucide-react";
import { BareButton, dsFocus, dsIcon, dsMotion, dsText } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { plural } from "../shared/status/format.js";
import { dsStatusOf, PROPOSED_STATUS } from "../shared/status/status-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { LinkedRunChip, QueueAttemptSelector } from "./queue-chips.js";
import {
  canViewAllMembers, NO_MEMBERS, queueMemberKey, queueMemberLines, queueMemberPresentation, queueMemberRollup,
  queueRowTitle, type OperationSurfaceWire, type QueueBatch, type QueueMemberLine, type QueueSurfaceWire,
} from "./queue-model.js";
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

function MemberLine({ line, workflowLabel, selectedRunId, selected, onSelect, onSelectRun }: {
  line: QueueMemberLine;
  workflowLabel: string;
  selectedRunId?: string;
  selected: boolean;
  onSelect?: () => void;
  onSelectRun: (runId: string) => void;
}) {
  const view = queueMemberPresentation(line, selectedRunId, workflowLabel);
  const status = dsStatusOf(view.status);
  const spec = PROPOSED_STATUS[view.paused ? "queued" : status];
  const Icon = view.paused ? Pause : spec.icon;
  return <tr data-demo-row-id={view.key}
    data-queue-record-id={line.kind === "record" && line.member.kind === "record" ? line.member.record.recordId : undefined}
    title={`${view.title} — ${view.statusAccessibleLabel.toLowerCase()}`}
    onClick={onSelect === undefined ? undefined : event => { event.stopPropagation(); onSelect(); }}
    className={cn(dsText.body, dsMotion.fast, "h-[var(--ds-h-queue-member-line)] cursor-pointer hover:bg-[var(--ds-surface-3)]", selected && "bg-[var(--ds-surface-selected)]")}
  >
    <td className="max-w-0 border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)]">
      <div className="flex min-w-0 items-center gap-[var(--ds-space-snug)]">
        <Icon aria-hidden className={cn(dsIcon.sm, "shrink-0", spec.iconClass, status === "running" && !view.paused && "animate-spin motion-reduce:animate-none")} />
        <BareButton type="button" title={view.buttonTitle} disabled={onSelect === undefined}
          aria-label={view.accessibleName} aria-pressed={selected} onClick={event => { event.stopPropagation(); onSelect?.(); }}
          className={cn("min-w-0 truncate text-left text-[color:var(--ds-fg)]", dsFocus)}
        >{view.title}</BareButton>
        {view.native !== undefined && view.native.item.attempts.length > 1 && <QueueAttemptSelector title={view.title}
          surface={view.native.surface} item={view.native.item} selectedRunId={String(view.native.surface.runId)} onSelect={onSelectRun} />}
      </div>
      {view.native !== undefined && <StartedByLine surface={view.native.surface} className="block" />}
    </td>
    <td className={cn(dsText.meta, "w-px whitespace-nowrap border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-right", view.paused ? spec.soloTone : status === "waiting" || status === "running" ? "text-ui-info" : status === "failed" ? "text-ui-danger" : spec.soloTone)}>
      <span aria-label={view.statusAccessibleLabel}>{view.statusLabel}</span>
      {view.native?.surface.workflowUnavailable === true && <span className="ml-2">{UNAVAILABLE_WORKFLOW_LABEL}</span>}
    </td>
  </tr>;
}


const disclosureLink = cn(
  dsText.meta,
  "inline-flex cursor-pointer items-center gap-[var(--ds-space-tight)]",
  dsFocus,
  dsMotion.fast,
  "text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
);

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
  const ordered = queueMemberLines(surface, members);
  const rollup = queueMemberRollup(surface, members);
  const wellOpen = state.openWells.has(itemKey);
  const canExpand = ordered.length > MEMBER_WELL_LINES;
  /** Offer roster navigation only when its destination handler exists. */
  const batch = "kind" in surface ? surface : undefined;
  const title = "kind" in surface ? "Person Lookup" : queueRowTitle(surface);
  const workflowLabel = "kind" in surface ? title : workflowLabelOf(surface.workflowId);
  const canOpenRoster = batch === undefined && canViewAllMembers(rollup.total) && handlers.onOpenRoster !== undefined;
  const { onToggleWell, onOpenRoster } = handlers;

  const disclosures = (
    <>
      {canExpand && onToggleWell !== undefined && (
        <BareButton
          type="button"
          aria-expanded={wellOpen}
          onClick={(event) => {
            event.stopPropagation();
            onToggleWell(itemKey);
          }}
          className={disclosureLink}
        >
          {wellOpen ? <ChevronUp aria-hidden className={dsIcon.sm} /> : <ChevronDown aria-hidden className={dsIcon.sm} />}
          {wellOpen ? "Collapse" : "Expand"}
        </BareButton>
      )}
      {/* Inline inspection and roster navigation serve different tasks; expansion does not remove the route. */}
      {canOpenRoster && onOpenRoster !== undefined && (
        <BareButton
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (!("kind" in surface)) onOpenRoster(surface.runId);
          }}
          className={disclosureLink}
        >
          <ArrowRight aria-hidden className={dsIcon.sm} />
          View full list
        </BareButton>
      )}
    </>
  );

  const showDisclosures = (canExpand && onToggleWell !== undefined) || canOpenRoster;

  return (
    <MemberWell
      open={wellOpen && canExpand}
      header={(batch !== undefined || ordered.length > 0 && ordered.length < rollup.total) && (
        <div className={cn(dsText.meta, "flex flex-wrap items-center gap-[var(--ds-space-base)] border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
          {batch !== undefined && <span>{plural(rollup.total, "person", "people")} on this day</span>}
          {batch === undefined && ordered.length > 0 && ordered.length < rollup.total && <span>
            {ordered.length} of {plural(rollup.total, "member")} loaded
          </span>}
        </div>
      )}
      footer={
        showDisclosures ? (
          <div
            className={cn(
              "grid shrink-0 border-t border-[color:var(--ds-border-subtle)] bg-[var(--ds-surface-2)]",
              canExpand && canOpenRoster ? "grid-cols-2" : "grid-cols-1",
              "[&>button]:h-[var(--ds-h-member-line)] [&>button]:w-full [&>button]:justify-center",
              "[&>button+button]:border-l [&>button+button]:border-[color:var(--ds-border-subtle)]",
            )}
          >
            {disclosures}
          </div>
        ) : undefined
      }
    >
      <table aria-label={`Members of ${title}`} className="w-full border-collapse text-left [&_tbody>tr:last-child>td]:border-b-0">
        <thead className="sticky top-0 bg-[var(--ds-surface-2)]">
          <tr className={cn(dsText.meta, "h-[var(--ds-h-queue-member-head)] text-[color:var(--ds-fg-secondary)]")}>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] font-medium">Name</th>
            <th scope="col" className="border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)] text-right font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {ordered.length === 0 && <tr><td colSpan={2} className={cn(dsText.body, "px-[var(--ds-space-base)] py-[var(--ds-space-cozy)] text-[color:var(--ds-fg-muted)]")}>Members not loaded</td></tr>}
          {ordered.map(line => {
            if (line.kind === "record") {
              const selected = state.selectedMember !== undefined && queueMemberKey(state.selectedMember) === line.key;
              return <MemberLine key={line.key} line={line} workflowLabel={workflowLabel} selected={selected} onSelectRun={handlers.onSelect}
                onSelect={handlers.onOpenMember === undefined ? undefined : () => handlers.onOpenMember?.(line.member)} />;
            }
            const item = line.item;
            const visible = item.attempts.find(attempt => String(attempt.runId) === state.selectedRunId) ?? item.representative;
            const selected = item.attempts.some(attempt => String(attempt.runId) === state.selectedRunId);
            return <Fragment key={line.key}>
              <MemberLine line={line} workflowLabel={workflowLabel} selectedRunId={state.selectedRunId} selected={selected}
                onSelect={() => handlers.onSelect(String(visible.runId))}
                onSelectRun={handlers.onSelect} />
              {(visible.linkedRuns.length > 0 || visible.surfaceKind === "operation" && (visible.memberRunIds.length > 0 || (visible.recordMembers?.members.length ?? 0) > 0)) && <tr><td colSpan={2}>
                {visible.linkedRuns.length > 0 && <div className="flex flex-wrap gap-2 px-3 py-2">
                  {visible.linkedRuns.map(link => <LinkedRunChip key={link.runId} link={link} onOpen={() => handlers.onOpenLinked?.(link)} />)}
                </div>}
                {visible.surfaceKind === "operation" && (visible.memberRunIds.length > 0 || (visible.recordMembers?.members.length ?? 0) > 0) && <GroupMemberList
                  surface={visible} itemKey={item.key} members={membersOf?.get(visible.runId) ?? NO_MEMBERS}
                  membersOf={membersOf} state={state} handlers={handlers} workflowLabelOf={workflowLabelOf} />}
              </td></tr>}
            </Fragment>;
          })}
        </tbody>
      </table>
    </MemberWell>
  );
}
