import { AlertTriangle } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { dsIcon, dsText } from "../../ds/ui.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { StatusBadge } from "../shared/status/status.js";
import { DryRunMark } from "../run-detail/run-state-chips.js";
import { HeaderChips } from "./queue-chips.js";
import { queueMemberRollup } from "./queue-members-model.js";
import { queueRowTitleTooltip } from "./queue-model.js";
import { splitRowTitle } from "./queue-row-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function renameHandler({ surface, batch, handlers }: QueueRowProps) {
  const { onRenameTitle } = handlers;
  return batch === undefined && onRenameTitle !== undefined
    && surface.actions.some((action) => action.kind === "command" && action.command === "rename")
    ? onRenameTitle : undefined;
}

function RowTitle({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, state } = row;
  const { title, workflowLabel, view } = derived;
  const titleTooltip = batch === undefined ? queueRowTitleTooltip(surface) : undefined;
  const titleParts = splitRowTitle(title);
  const renameTitle = renameHandler(row);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-[var(--ds-space-snug)]">
      <RenameableTitle
        data-demo-row-title
        name={title}
        {...(renameTitle === undefined ? {} : { onRename: (name: string) => renameTitle(surface.runId, name) })}
        inputClassName={dsText.title}
        className={cn(
          dsText.title,
          "flex min-w-0 font-normal text-[color:var(--ds-fg-list)]",
        )}
        title={titleTooltip ?? title}
      >
        <span data-queue-title-head className="min-w-0 truncate">{titleParts.head}</span>
        {titleParts.tail !== "" && <span data-queue-title-tail className="shrink-0 whitespace-pre">{titleParts.tail}</span>}
      </RenameableTitle>
      {(surface.workflowUnavailable === true || surface.workflowId !== state.panelWorkflowId) && (
        <span className={view.chips.workflow}>
          {surface.workflowUnavailable === true ? UNAVAILABLE_WORKFLOW_LABEL : workflowLabel}
        </span>
      )}
    </div>
  );
}

function RowLabels({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { outcome, surface, membersOf, state } = row;
  const { view, members } = derived;
  const { chips, batchCount } = view;
  return (
    <div data-queue-labels className="ml-auto flex shrink-0 flex-nowrap items-center justify-end gap-[var(--ds-space-snug)]">
      {batchCount !== undefined ? <>
        {chips.test !== undefined && <span title={chips.test.title} className={chips.test.className}>test</span>}
        {chips.rehearsal !== undefined && <DryRunMark title={chips.rehearsal.title} />}
        {chips.warning !== undefined && <span className={chips.warning.className} title={chips.warning.title}>
          <AlertTriangle aria-hidden className={dsIcon.sm} />{chips.warning.count}
        </span>}
        <StatusBadge status={view.badge.status} presentation="queue" />
        <span data-queue-member-count className={batchCount.className} title="People who completed on this day">
          {batchCount.text}
        </span>
      </> : <HeaderChips outcome={outcome} surface={surface} view={view} nowIso={state.nowIso}
        rollup={surface.surfaceKind === "operation" ? queueMemberRollup(surface, members, membersOf) : undefined} />}
    </div>
  );
}

export function RowHeading({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  return (
    <div className="flex min-w-0 items-center gap-x-[var(--ds-space-base)]">
      <RowTitle row={row} derived={derived} />
      <RowLabels row={row} derived={derived} />
    </div>
  );
}
