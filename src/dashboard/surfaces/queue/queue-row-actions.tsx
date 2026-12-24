import { RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FooterActions } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { QueueAttemptSelector } from "./queue-chips.js";
import type { QueueSurfaceWire } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";
import type { QueueHandlers } from "./queue.js";

const ROW_KEYS: ReadonlySet<string> = new Set(["pause", "resume", "rerun", "cancel", "cancel-tree"]);

function rowActions(actions: readonly ActionDescriptorWire[]): readonly ActionDescriptorWire[] {
  const reruns = actions.some(action => action.key === "rerun");
  return actions.filter(action => ROW_KEYS.has(action.key) || (action.key === "retry-member" && !reruns));
}

export function QueueButtons({ name, surface, actions, onAction, children }: {
  name: string; surface: QueueSurfaceWire; actions: readonly ActionDescriptorWire[]; onAction: QueueHandlers["onAction"]; children?: ReactNode;
}) {
  return <span data-queue-row-actions role="group" aria-label={`Actions for ${name}`} className="queue-row-buttons" onClick={event => event.stopPropagation()}>
    {children}
    <FooterActions actions={rowActions(actions)} target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })} />
  </span>;
}

export function QueueRowActions({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const reason = useDashboardReadOnlyReason();
  const { surface, batch, itemGroup, handlers } = row;
  const { onAction } = handlers;
  if (batch !== undefined) return null;
  const reruns = derived.actions.some(action => action.key === "rerun");
  const retryFailed: readonly (() => void)[] = surface.surfaceKind !== "operation" || reruns ? [] : derived.members.flatMap(member => derived.actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member")
    .map(action => () => onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision })));
  return <QueueButtons name={derived.title} surface={surface} actions={derived.actions} onAction={onAction}>
    {itemGroup !== undefined && itemGroup.attempts.length > 1 && <QueueAttemptSelector title={derived.title} surface={surface} item={itemGroup}
      selectedRunId={String(surface.runId)} onSelect={handlers.onSelect} />}
    {retryFailed.length > 0 && <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
      disabled={reason !== undefined} label={`Retry ${retryFailed.length} failed`}
      onClick={() => { retryFailed.forEach(run => run()); }} />}
  </QueueButtons>;
}
