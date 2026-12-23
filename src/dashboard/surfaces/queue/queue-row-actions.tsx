import { RotateCcw } from "lucide-react";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { FooterActions } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { QueueAttemptSelector } from "./queue-chips.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { queueRowTitle } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const REVEALED = cn(
  "-my-[var(--ds-space-hair)] hidden items-center gap-[var(--ds-space-hair)] group-hover:flex",
  "group-has-[:focus-visible]:flex group-data-[selected]:flex has-[[aria-expanded=true]]:flex",
);

function BatchPersonActions({ row, derived, batch }: { row: QueueRowProps; derived: RowDerived; batch: QueueBatch }) {
  const { onAction } = row.handlers;
  const member = batch.items.flatMap(item => item.attempts).find(attempt => attempt.runId === row.state.selectedRunId);
  const name = member === undefined ? undefined : queueRowTitle(member);
  return <div data-queue-member-actions role="group"
    aria-label={member === undefined ? "Person actions — no person selected" : `Actions for ${name}, attempt ${member.attempt}`}
    title={member === undefined ? "Select a person for run actions"
      : `${name} · attempt ${member.attempt} · run ${member.runId} · revision ${member.rowRevision}`}
    className="-my-[var(--ds-space-hair)] flex items-center gap-[var(--ds-space-hair)]">
    <span className="sr-only">{member === undefined ? "Select a person for run actions" : `Selected person: ${name}, attempt ${member.attempt}`}</span>
    {member !== undefined && <FooterActions actions={derived.actionsOf(member)}
      target={{ runId: member.runId, expectedVersion: member.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })} />}
  </div>;
}

export function QueueRowActions({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const reason = useDashboardReadOnlyReason();
  const { surface, batch, itemGroup, handlers } = row;
  const { onAction, onPreviewAction } = handlers;
  if (batch !== undefined) return <BatchPersonActions row={row} derived={derived} batch={batch} />;
  const retryFailed: readonly (() => void)[] = surface.surfaceKind !== "operation" ? [] : derived.members.flatMap(member => derived.actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member")
    .map(action => () => onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision })));
  return <div data-queue-row-actions className={REVEALED}>
    {itemGroup !== undefined && itemGroup.attempts.length > 1 && <QueueAttemptSelector title={derived.title} surface={surface} item={itemGroup}
      selectedRunId={String(surface.runId)} onSelect={handlers.onSelect} />}
    {retryFailed.length > 0 && <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
      disabled={reason !== undefined} label={`Retry ${retryFailed.length} failed`} title={`Retry the ${retryFailed.length} failed ${retryFailed.length === 1 ? "person" : "people"} only`}
      onClick={event => { event.stopPropagation(); retryFailed.forEach(run => run()); }} />}
    <FooterActions
      actions={derived.actions}
      target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onPreviewAction === undefined ? {} : { onPreviewAction: (action: 'retry' | 'delete') => onPreviewAction(action, [surface.runId]) })}
      {...(onAction === undefined ? {} : { onAction })}
    />
  </div>;
}
