import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import type { NotificationDisplayContext } from "../../../models/dashboard/notification-wire.js";

export const UNAVAILABLE_NOTIFICATION_SUMMARY = `${UNAVAILABLE_WORKFLOW_LABEL}. Open the run for details.`;

export function readStoredNotificationSummary(summary: string, resolve: (id: string) => unknown, workflowId: string | undefined,
  context: NotificationDisplayContext): string {
  const retired = workflowId !== undefined && resolve(workflowId) === undefined
    || (context.state === "available" || context.state === "workflow-only") && context.workflow === UNAVAILABLE_WORKFLOW_LABEL;
  return retired ? UNAVAILABLE_NOTIFICATION_SUMMARY : summary;
}
