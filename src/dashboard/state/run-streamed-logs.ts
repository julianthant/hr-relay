import type { RunPanel } from "../../models/dashboard/subscription.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { DashboardClient } from "../client/index.js";
import { keptRunLogsState, projectRunLogs, runPanelSnapshot, type RowIdentity, type RunLogAuthority, type ShownRunLogs } from "./run-log-adapter.js";
import { RunLogIdentityError } from "./run-log-identity.js";
import { identityRefusalReason } from "./run-log-notes.js";

export type RunWiringState = Readonly<Partial<ShownRunLogs> & { state: "loading" | "loaded" | "failed"; error?: string; retryable?: boolean; missing?: true; diagnostic?: unknown }>;

function catalogText(code: "RUN_LOG_DISPLAY_VALUE_UNMAPPED" | "LOGS_READ_FAILED_TITLE"): string {
  return formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
}

function failedState(diagnostic: unknown, error = catalogText("LOGS_READ_FAILED_TITLE"), retryable = false, shown?: ShownRunLogs): RunWiringState {
  return { state: "failed", retryable, diagnostic, error, ...shown };
}

function refusedPanelState(error: Extract<RunPanel, { state: "refused" }>["error"], kept: ShownRunLogs | undefined, refusedAgain: boolean): RunWiringState {
  const { code, retryable } = error;
  if (code === "LOGS_IDENTITY_REFUSED") return failedState(error, identityRefusalReason(undefined));
  if (code === "RUN_LOG_DISPLAY_VALUE_UNMAPPED") return failedState(error, catalogText("RUN_LOG_DISPLAY_VALUE_UNMAPPED"), retryable);
  if (code === "TARGET_NOT_FOUND") return { ...failedState(error), missing: true };
  const readAgain = retryable || code === "INTERNAL_FAILURE" || code === "DASHBOARD_READ_FAILED";
  if (kept !== undefined && !refusedAgain && readAgain) return { state: "loading", ...kept };
  return failedState(error, undefined, retryable, kept);
}

type StreamedRun = Readonly<{ client: Pick<DashboardClient, "artifactUrl">; authority: RunLogAuthority; row: RowIdentity;
  panel: RunPanel | undefined; candidate: Extract<RunPanel, { state: "available" }> | undefined; behind: boolean; confirmed: boolean; refusedAgain: boolean }>;

function checkedPanelState({ client, row, behind }: StreamedRun, panel: NonNullable<StreamedRun["candidate"]>): Readonly<{ state: RunWiringState; shown?: ShownRunLogs }> {
  try {
    if (behind) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
    const snapshot = runPanelSnapshot(row, panel);
    const shown = { snapshot, projection: projectRunLogs(snapshot, client) };
    return { state: { state: snapshot.detail.rowRevision >= row.rowRevision ? "loaded" : "loading", ...shown }, shown };
  } catch (cause) {
    return { state: failedState(cause, cause instanceof RunLogIdentityError ? identityRefusalReason(cause) : undefined) };
  }
}

export function streamedRunState(run: StreamedRun): RunWiringState {
  const { client, authority, row, panel, candidate, confirmed } = run;
  const checked = candidate === undefined ? undefined : checkedPanelState(run, candidate);
  if (checked !== undefined && panel === candidate) return checked.state;
  const shown = confirmed ? keptRunLogsState(client, authority, row) : checked?.shown;
  if (panel?.state === "refused") return refusedPanelState(panel.error, shown, run.refusedAgain);
  if (shown === undefined) return { state: "loading" };
  return run.refusedAgain ? failedState(undefined, undefined, true, shown) : { state: "loading", ...shown };
}
