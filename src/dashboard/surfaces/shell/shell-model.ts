import { useCallback,useState } from "react";
import { z } from "zod";
import { WorkflowBootstrapPrimitiveSchema } from "../../../models/dashboard/bootstrap.js";
import type {
QueueSurfaceWireSchema,
StatusCountWireSchema,
WorkflowCountWireSchema
} from "../../../models/dashboard/projection.js";
import { dsFocus,dsMotion,dsRadius,dsText } from "../../ds/ui.js";
import { usePersonPreferences } from "../../lib/person-preferences.js";
import { cn } from "../../lib/utils.js";
import { NEEDS_YOU_STATUSES, type QueueStatus } from "../shared/status/status-model.js";
import {
groupWorkflowsByCategory,
type WorkflowCategoryGroup,
} from "../workflows/workflow-category.js";


export type WorkflowCountWire = z.infer<typeof WorkflowCountWireSchema>;


export type StatusCountWire = z.infer<typeof StatusCountWireSchema>;


export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;


export type WorkflowBootstrapPrimitive = z.infer<typeof WorkflowBootstrapPrimitiveSchema>;


export function parseWorkflows(workflows: readonly unknown[]): WorkflowBootstrapPrimitive[] {
  return z.array(WorkflowBootstrapPrimitiveSchema).parse(workflows);
}

export function useSelectedWorkflow(workflows: readonly { readonly id: string }[]): {
  selectedWorkflowId: string;
  setSelectedWorkflowId: (workflowId: string) => boolean;
  canSelectWorkflowId: (workflowId: string) => boolean;
} {
  const preferences = usePersonPreferences();
  const selected = preferences.value.selectedWorkflowId;
  const change = preferences.change;
  const canSelectWorkflowId = useCallback((id: string) => workflows.some(workflow => workflow.id === id), [workflows]);
  const initialId = canSelectWorkflowId(selected) ? selected : workflows[0]?.id ?? "";
  const [choice, setChoice] = useState({ change, saved: selected, id: initialId });
  let current = choice;
  if (choice.change !== change || choice.saved !== selected) current = { change, saved: selected, id: initialId };
  else if (choice.id !== "" && !canSelectWorkflowId(choice.id)) current = { ...choice, id: "" };
  if (current !== choice) setChoice(current);
  const selectedWorkflowId = current.id;
  const setSelectedWorkflowId = useCallback((id: string) => {
    if (!canSelectWorkflowId(id)) return false;
    setChoice({ change, saved: selected, id });
    if (id !== selected) void change?.({ "preferences.selectedWorkflowId": { set: id } });
    return true;
  }, [canSelectWorkflowId, change, selected]);
  return { selectedWorkflowId, setSelectedWorkflowId, canSelectWorkflowId };
}

function servedCount<Entry>(entries: readonly Entry[], match: (entry: Entry) => boolean): number {
  const entry = entries.find(match);
  return entry === undefined ? 0 : (entry as { count: number }).count;
}


export function workflowCount(counts: readonly WorkflowCountWire[], workflowId: string): number {
  return servedCount(counts, (entry) => String(entry.workflowId) === workflowId);
}


export function statusCount(counts: readonly StatusCountWire[], status: QueueStatus): number {
  return servedCount(counts, (entry) => entry.status === status);
}


export function workflowStatusCounts(
  counts: readonly WorkflowCountWire[],
  workflowId: string,
  additionalWorkflows?: ReadonlySet<string>,
): readonly StatusCountWire[] {
  if (additionalWorkflows === undefined || additionalWorkflows.size === 0) {
    return counts.find((entry) => entry.workflowId === workflowId)?.statusCounts ?? [];
  }
  const totals = new Map<StatusCountWire["status"], number>();
  for (const entry of counts) {
    if (entry.workflowId !== workflowId && !additionalWorkflows.has(entry.workflowId)) continue;
    for (const { status, count } of entry.statusCounts) totals.set(status, (totals.get(status) ?? 0) + count);
  }
  return [...totals].map(([status, count]) => ({ status, count }));
}


export function activeCount(counts: readonly StatusCountWire[]): number {
  return statusCount(counts, "queued") + statusCount(counts, "running") + statusCount(counts, "cancelling");
}


export function activeStatusWords(counts: readonly StatusCountWire[]): string {
  return statusCount(counts, "cancelling") > 0 ? "queued, running or cancelling" : "queued or running";
}


export function totalCount(counts: readonly StatusCountWire[]): number {
  return counts.reduce((total, entry) => total + entry.count, 0);
}



export const toolbarControl = (): string =>
  cn(
    "inline-flex shrink-0 cursor-pointer items-center border",
    "h-[var(--ds-h-toolbar)] gap-[var(--ds-space-snug)] px-[var(--ds-space-base)]",
    dsRadius.md,
    dsText.meta,
    dsFocus,
    dsMotion.fast,
    "active:translate-y-px",
  );


export type WorkflowRailGroup = WorkflowCategoryGroup<WorkflowBootstrapPrimitive>;


export function buildWorkflowRailGroups(
  workflows: readonly WorkflowBootstrapPrimitive[],
): WorkflowRailGroup[] {
  return groupWorkflowsByCategory(workflows)
    .map((group) => ({
      ...group,
      entries: group.entries.filter(
        (node) => node.entry.role.kind === "standalone" || node.entry.role.kind === "composition",
      ),
    }))
    .filter((group) => group.entries.length > 0);
}



export type StatusBucket = "all" | "needsYou" | QueueStatus;


const STATUS_PILL_ORDER: QueueStatus[] = [
  "queued",
  "running",
  "cancelling",
  "awaiting-approval",
  "blocked",
  "done",
  "partial",
  "failed",
  "interrupted",
  "cancelled",
];


export function statusPillOrder(counts: readonly StatusCountWire[], active: StatusBucket): QueueStatus[] {
  return STATUS_PILL_ORDER.filter((status) =>
    status !== "cancelling" || active === status || statusCount(counts, status) > 0);
}


export function needsYouCount(counts: readonly StatusCountWire[]): number {
  return NEEDS_YOU_STATUSES.reduce((total, status) => total + statusCount(counts, status), 0);
}
export { buildSessionPanelView,canStopWorker,sessionMembershipForWorker,workerBrowserView,workerDirectiveNote,workerElapsedSeconds } from "../sessions/session-panel-model.js";
export { buildSessionPoolGroups,planPoolIntent,poolFactsForWorkflow,poolIndexOfWorkerId,poolMemberWorkerId,poolSlotIsUnmet,sessionPoolGroupFor } from "../sessions/session-pool-model.js";
export { ALWAYS_TALLIED,capacityChip,connectionTone,WORKER_STATE_ORDER,WORKER_TONE } from "../sessions/session-worker-tone.js";
export type { WorkerBrowserSlot,WorkerSessionMembership } from "../sessions/session-panel-model.js";
export type { PoolPlanIntent,SessionPoolGroup,SessionPoolMemberSlot,WorkerPoolFacts } from "../sessions/session-pool-model.js";
export type { WorkerCardWire,WorkerPoolWire,WorkerState } from "../sessions/worker-wire.js";
