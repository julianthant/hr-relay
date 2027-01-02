import type { ComponentType } from "react";
import type { BulkBatchOutcome } from "./commands/bulk-dispatch.js";
import type { CommandRecoveryEntry } from "../surfaces/shared/actions/command-recovery-model.js";
import type { InboxWiring } from "../state/inbox-wiring-adapter.js";
import type { NotificationTarget } from "../../models/notifications/notification-target.js";
import type { QueueSurfaceWire } from "../../models/dashboard/projection.js";
import type { NavbarData } from "../surfaces/shell/search/navbar-view-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { RunNavigation } from "./navigation/run-navigation.js";
import type { PaletteSheet } from "../surfaces/shell/search/search-palette-model.js";
import type { CommandResultFeedEntry } from "../surfaces/shared/actions/actions-model.js";
import configuredSources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };
import type { SessionsHarness } from "../surfaces/sessions/use-sessions.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import type { DashboardActionHandler } from "../surfaces/shared/actions/actions.js";
import type { ActivityReportHook } from "../surfaces/activity/activity.js";
import { WorkflowSourcePolicySchema, type WorkflowSource, type WorkflowSourcePolicy } from "../../models/config/dashboard-workflow-sources.js";

export type { WorkflowSource, WorkflowSourcePolicy } from "../../models/config/dashboard-workflow-sources.js";
export { servesWorkflowRuns } from "../../models/config/dashboard-workflow-sources.js";

export const WORKFLOW_SOURCES = Object.freeze(WorkflowSourcePolicySchema.parse(configuredSources));

export function readWorkflowSource(id: string, policy: WorkflowSourcePolicy): WorkflowSource | "unavailable" {
  return Object.hasOwn(policy, id) ? policy[id] ?? "unavailable" : "unavailable";
}

export function workflowSource(id: string, policy: WorkflowSourcePolicy = WORKFLOW_SOURCES): WorkflowSource {
  const source = readWorkflowSource(id, policy);
  if (source === "unavailable") throw new Error(`WORKFLOW_SOURCE_UNDECLARED: ${id}`);
  return source;
}

export function storedRunWorkflowSource(row: QueueSurfaceWire, policy: WorkflowSourcePolicy): WorkflowSource | "unavailable" {
  if (row.workflowUnavailable === true) return "unavailable";
  return row.parent === null ? readWorkflowSource(row.workflowId, policy) : "served";
}

export type RunNavigationContext = Readonly<{
  day: string;
  rows: readonly QueueSurfaceWire[];
  canSelectWorkflowId: (id: string) => boolean;
  resolveServed: () => Promise<RunNavigation>;
}>;
export interface InboxHarnessInput {
  readonly day: string; readonly nowIso: string; readonly anchorIso: string; readonly rows?: readonly QueueSurfaceWire[];
  readonly workflowLabel: (id: string) => string; readonly unavailable?: string;
}
export interface SearchHarnessInput {
  readonly today: string; readonly day: string; readonly unavailable?: string; readonly rows: readonly QueueSurfaceWire[]; readonly workflowLabel: (id: string) => string;
}

export interface DashboardHarness {
  readonly Host?: ComponentType;
  readonly LogPreview?: ComponentType<{ selection: LogSelection; onAction?: DashboardActionHandler }>;
  readonly logsChildRows?: true;
  readonly commandResults?: readonly CommandResultFeedEntry[];
  readonly bulkOutcome?: BulkBatchOutcome;
  readonly unknownCommand?: CommandRecoveryEntry;
  readonly useInbox?: (input: InboxHarnessInput) => InboxWiring;
  readonly useSearch?: (input: SearchHarnessInput) => NavbarData;
  readonly resolveRun?: (target: NotificationTarget, route: AppRouteState, context: RunNavigationContext) => Promise<RunNavigation>;
  readonly paletteSheets?: readonly PaletteSheet[];
}

export interface WorkflowComposition {
  readonly harness?: DashboardHarness;
  readonly sources: WorkflowSourcePolicy;
  readonly dataSources?: WorkflowSourcePolicy;
  readonly servedDay?: boolean;
  readonly sessionsHarness?: SessionsHarness;
  readonly useActivityReport?: ActivityReportHook;
}

export function workflowComposition(sources: WorkflowSourcePolicy): WorkflowComposition {
  return Object.freeze({ sources });
}

export const PRODUCT_WORKFLOW_COMPOSITION = workflowComposition(WORKFLOW_SOURCES);
export const productWorkflowComposition = () => PRODUCT_WORKFLOW_COMPOSITION;
