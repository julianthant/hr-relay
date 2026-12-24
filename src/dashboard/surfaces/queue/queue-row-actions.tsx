import { RotateCcw } from "lucide-react";
import { Children, useState, type ReactNode } from "react";
import { actionsAt, type ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FooterActions } from "../shared/actions/actions.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import type { QueueSurfaceWire } from "./queue-model.js";
import type { QueueHandlers } from "./queue.js";

export function QueueButtons({ name, surface, actions, onAction, className = "queue-row-buttons", children }: {
  className?: string; name: string; surface: QueueSurfaceWire; actions: readonly ActionDescriptorWire[]; onAction: QueueHandlers["onAction"]; children?: ReactNode;
}) {
  if (actionsAt(actions, "footer").length === 0 && Children.toArray(children).length === 0) return null;
  return <span data-queue-row-actions role="group" aria-label={`Actions for ${name}`} className={className} onClick={event => event.stopPropagation()}>
    {children}
    <FooterActions actions={actions} target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })} />
  </span>;
}

export type Retries = readonly (() => Promise<void>)[];

export function RetryFailed({ retries }: { retries: Retries }) {
  const reason = useDashboardReadOnlyReason();
  const [sent, setSent] = useState(false);
  return <IconActionButton tone="primary" icon={<RotateCcw aria-hidden className={dsIcon.md} />}
    disabled={reason !== undefined} pending={sent} label={`Retry ${retries.length} failed`}
    onClick={() => {
      setSent(true);
      void Promise.all(retries.map(retry => retry())).finally(() => setSent(false));
    }} />;
}
