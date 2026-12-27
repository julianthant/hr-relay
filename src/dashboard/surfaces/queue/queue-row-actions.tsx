import { RotateCcw } from "lucide-react";
import { Children, useState, type ReactNode } from "react";
import { actionsAt, type ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FooterActions } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { QueueAttemptSelector } from "./queue-chips.js";
import type { QueueSurfaceWire } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";
import type { QueueHandlers } from "./queue.js";

export function QueueButtons({ name, surface, actions, onAction, children }: {
  name: string; surface: QueueSurfaceWire; actions: readonly ActionDescriptorWire[]; onAction: QueueHandlers["onAction"]; children?: ReactNode;
}) {
  if (actionsAt(actions, "footer").length === 0 && Children.toArray(children).length === 0) return null;
  return <span data-queue-row-actions role="group" aria-label={`Actions for ${name}`} className="queue-row-buttons" onClick={event => event.stopPropagation()}>
    {children}
    <FooterActions actions={actions} target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })} />
  </span>;
}

type Retries = readonly (() => Promise<void>)[];

function RetryFailed({ retries }: { retries: Retries }) {
  const reason = useDashboardReadOnlyReason();
  const [sent, setSent] = useState(false);
  return <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
    disabled={reason !== undefined} pending={sent} label={`Retry ${retries.length} failed`}
    onClick={() => {
      setSent(true);
      void Promise.all(retries.map(retry => retry())).finally(() => setSent(false));
    }} />;
}

export function QueueRowActions({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, itemGroup, handlers } = row;
  const { onAction } = handlers;
  if (batch !== undefined) return null;
  const retryFailed: Retries = surface.surfaceKind !== "operation" ? [] : derived.members.flatMap(member => derived.actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member"
      && (action.placement.includes("group") || derived.solo?.kind === "run" && derived.solo.item.representative.runId === member.runId))
    .map(action => async () => { await onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision }); }));
  return <QueueButtons name={derived.title} surface={surface} actions={derived.actions} onAction={onAction}>
    {itemGroup !== undefined && itemGroup.attempts.length > 1 && <QueueAttemptSelector title={derived.title} surface={surface} item={itemGroup}
      selectedRunId={String(surface.runId)} onSelect={handlers.onSelect} />}
    {retryFailed.length > 0 && <RetryFailed retries={retryFailed} />}
  </QueueButtons>;
}
