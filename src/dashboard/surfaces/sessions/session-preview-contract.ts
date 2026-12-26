import type { ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import type { CommandExecutionScope, CommandExecutor } from "../../app/commands/command-executor.js";
import type { DashboardDayState } from "../../state/use-dashboard-day.js";
import type { SessionControl, SessionsViewState } from "./sessions-view-model.js";

export type SessionPreviewRequest = Readonly<
  | { id: string; target: string; action: SessionControl; authorityKey?: string }
  | { id: string; target: string; action: "refresh"; browserIds: readonly string[]; nativeCommandIds?: readonly string[]; authorityKey?: string }
  | { id: string; target: "add"; action: "add"; workflow: string; count: number; ordinal: number }
>;
export type SessionPreviewResult = Readonly<{ data?: SessionsViewState } & ({ id: string; state: "confirmed" } | { id: string; state: "refused" | "uncertain"; message: string; code?: ErrorCatalogCode })>;
export type SessionPreviewOperation = Readonly<{ request: SessionPreviewRequest; state: "pending" | "confirmed" | "refused"; message: string; code?: ErrorCatalogCode }>;
export interface SessionPreviewCommandPort {
  send(request: SessionPreviewRequest): Promise<SessionPreviewResult>;
  check(request: SessionPreviewRequest, signal?: AbortSignal): Promise<SessionPreviewResult>;
  retained?(): readonly SessionPreviewOperation[];
  afterSettled?(request: SessionPreviewRequest): Promise<SessionPreviewOperation | undefined>;
  abandon?(request: SessionPreviewRequest): Promise<void>;
}

export interface SessionCommandBinding {
  readonly client: DashboardClient;
  readonly executor: CommandExecutor;
  readonly scope: CommandExecutionScope;
  readonly dayState: DashboardDayState;
  readonly day: string;
  readonly now: () => string;
  readonly workflowId?: string;
}

export type AddRequest = Extract<SessionPreviewRequest, { action: "add" }>;
export type RefreshRequest = Extract<SessionPreviewRequest, { action: "refresh" }>;
export type ControlRequest = Exclude<SessionPreviewRequest, AddRequest | RefreshRequest>;

export const FAILED: Readonly<Record<SessionPreviewRequest["action"], string>> = { add: "Workers weren't added.", refresh: "Could not refresh the sessions",
  pause: "Could not pause this worker", resume: "Could not resume this worker", retry: "Could not restart this worker", stop: "Could not stop this worker", remove: "Could not remove this worker" };

export const UNPROVEN: Readonly<Record<SessionPreviewRequest["action"], string>> = { add: "Added workers not confirmed", refresh: "Session refresh not confirmed",
  pause: "Pause not confirmed", resume: "Resume not confirmed", retry: "Restart not confirmed", stop: "Stop not confirmed", remove: "Removal not confirmed" };

export const label = (request: SessionPreviewRequest) => request.action === "add" ? "Workers added" : request.action === "refresh" ? "Idle sessions refreshed" : ({ pause: "Pause", resume: "Resume", retry: "Retry", stop: "Stop", remove: "Remove" }[request.action]);
