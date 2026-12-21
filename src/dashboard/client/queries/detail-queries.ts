import { ItemAttemptHistoryResponseSchema, type ItemAttemptHistoryResponse } from "../../../models/dashboard/item-attempt-history.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema, RunLogSearchQuerySchema, RunLogSearchResponseSchema,
  type RunDetailSectionResponse, type RunDetailWire, type RunLogSearchResponse } from "../../../models/dashboard/run-detail.js";
import { ArtifactIdSchema, DiagnosticBundleIdSchema } from "../../../rules/identity/ids.js";
import { RunPanelBatchIdsSchema, RunPanelBatchSchema } from "../../../models/dashboard/run-panel-batch.js";
import { ResumeCommandResultWireSchema, type ResumeCommandResultWire } from "../../../models/dashboard/resume-command-result.js";
import { RetryCommandResultWireSchema, type RetryCommandResultWire } from "../../../models/dashboard/retry-command-result.js";
import { DashboardClientError } from "../errors.js";
import { parseOrThrow } from "./query-parse.js";
import type { DashboardTransport } from "../transport.js";

function runIdentityError(context: string, code: string, requestedRunId: string): DashboardClientError {
  return new DashboardClientError({
    kind: "schema",
    code,
    message: `${context}: ${code}: response does not belong to requested run ${requestedRunId}`,
  });
}

export interface DetailQueries {
  runDetail(runId: string, signal?: AbortSignal): Promise<RunDetailWire>;
  runPanels(runIds: readonly string[], signal?: AbortSignal): Promise<ReturnType<typeof RunPanelBatchSchema.parse>>;
  runSection(runId: string, section: string, page?: RunSectionPage): Promise<RunDetailSectionResponse>;
  searchRunLogs?(runId: string, query: string, signal: AbortSignal): Promise<RunLogSearchResponse>;
  itemAttemptHistory(
    runId: string,
    options?: Readonly<{ limit?: number; cursor?: string; signal?: AbortSignal }>,
  ): Promise<ItemAttemptHistoryResponse>;
  diagnosticBundleManifestUrl(bundleId: string): string;
  diagnosticBundleAttachmentUrl(bundleId: string, artifactId: string): string;
  artifactUrl(artifactId: string): string;
  resumeCommandResult(commandId: string, signal?: AbortSignal): Promise<ResumeCommandResultWire>;
  retryCommandResult(commandId: string, target: RetryCommandTarget, signal?: AbortSignal): Promise<RetryCommandResultWire>;
}

type RetryCommandTarget = Readonly<{ runId: string; expectedVersion: number }>;
type RunSectionPage = { cursor?: string; signal?: AbortSignal; hostedRunIds?: readonly string[] };
type AttemptHistoryOptions = Readonly<{ limit?: number; cursor?: string; signal?: AbortSignal }>;

const signalInit = (signal: AbortSignal | undefined): RequestInit | undefined => signal === undefined ? undefined : { signal };

async function readRunDetail(transport: DashboardTransport, runId: string, signal?: AbortSignal): Promise<RunDetailWire> {
  const context = `GET /api/v1/runs/${runId}`;
  const detail = parseOrThrow(
    RunDetailWireSchema,
    context,
    await transport.requestJson(`/api/v1/runs/${encodeURIComponent(runId)}`, signalInit(signal)),
  );
  if (detail.runId !== runId) {
    throw runIdentityError(context, "RUN_DETAIL_IDENTITY_MISMATCH", runId);
  }
  return detail;
}

async function readRunPanels(transport: DashboardTransport, runIds: readonly string[], signal?: AbortSignal) {
  const ids = RunPanelBatchIdsSchema.parse(runIds);
  const context = "GET /api/v1/runs/panels";
  const params = new URLSearchParams({ ids: ids.join(",") });
  const panels = parseOrThrow(RunPanelBatchSchema, context,
    await transport.requestJson(`/api/v1/runs/panels?${params.toString()}`, signalInit(signal)));
  for (const [index, id] of ids.entries()) {
    if (panels.length !== ids.length || panels[index]?.detail.runId !== id) {
      throw runIdentityError(context, "RUN_DETAIL_IDENTITY_MISMATCH", id);
    }
  }
  return panels;
}

async function readRunSection(transport: DashboardTransport, runId: string, section: string, page: RunSectionPage): Promise<RunDetailSectionResponse> {
  const { cursor, signal, hostedRunIds = [] } = page;
  const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const context = `GET /api/v1/runs/${runId}/${section}`;
  const response = parseOrThrow(
    RunDetailSectionResponseSchema,
    context,
    await transport.requestJson(
      `/api/v1/runs/${encodeURIComponent(runId)}/${encodeURIComponent(section)}${query}`,
      signalInit(signal),
    ),
  );
  if (response.section !== section) throw runIdentityError(context, "RUN_SECTION_IDENTITY_MISMATCH", runId);
  const payload = response.payload;
  const owner = "runId" in payload ? payload.runId
    : "state" in payload && payload.state === "available" && "runId" in payload.value ? payload.value.runId : undefined;
  if (owner !== undefined && owner !== runId && !(section === "review" && hostedRunIds.includes(owner))) throw runIdentityError(context, "RUN_SECTION_IDENTITY_MISMATCH", runId);
  return response;
}

async function searchRunLogs(transport: DashboardTransport, runId: string, query: string, signal: AbortSignal): Promise<RunLogSearchResponse> {
  const path = `/api/v1/runs/${encodeURIComponent(runId)}/log-search`;
  const params = new URLSearchParams({ q: RunLogSearchQuerySchema.parse(query) });
  const context = `GET ${path}`;
  const response = parseOrThrow(RunLogSearchResponseSchema, context,
    await transport.requestJson(`/api/v1/runs/${encodeURIComponent(runId)}/log-search?${params.toString()}`, { signal }));
  if (response.runId !== runId) throw runIdentityError(context, "RUN_SECTION_IDENTITY_MISMATCH", runId);
  return response;
}

function attemptHistoryMismatch(response: ItemAttemptHistoryResponse, runId: string): boolean {
  const selectedRunId = response.state === "available" || response.state === "unavailable"
    ? response.selected.runId
    : response.selectedRunId;
  if (selectedRunId !== runId) return true;
  return response.state === "available"
    && (response.selected.state === "absent"
      || response.selected.workflowId !== response.item.workflowId
      || response.selected.itemId !== response.item.itemId
      || response.page.entries.some((entry) =>
        entry.workflowId !== response.item.workflowId || entry.itemId !== response.item.itemId));
}

async function readItemAttemptHistory(transport: DashboardTransport, runId: string, options: AttemptHistoryOptions = {}): Promise<ItemAttemptHistoryResponse> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;
  const path = `/api/v1/runs/${encodeURIComponent(runId)}/attempt-history` + suffix;
  const context = `GET ${path}`;
  const response = parseOrThrow(
    ItemAttemptHistoryResponseSchema,
    context,
    await transport.requestJson(path, options.signal === undefined ? undefined : { signal: options.signal }),
  );
  if (attemptHistoryMismatch(response, runId)) {
    throw runIdentityError(context, "RUN_ATTEMPT_HISTORY_IDENTITY_MISMATCH", runId);
  }
  return response;
}

function diagnosticBundleManifestUrl(transport: DashboardTransport, bundleId: string): string {
  const parsedBundleId = DiagnosticBundleIdSchema.parse(bundleId);
  return transport.resolveUrl(
    `/api/v1/diagnostic-bundles/${encodeURIComponent(parsedBundleId)}/manifest`,
  );
}

function diagnosticBundleAttachmentUrl(transport: DashboardTransport, bundleId: string, artifactId: string): string {
  const parsedBundleId = DiagnosticBundleIdSchema.parse(bundleId);
  const parsedArtifactId = ArtifactIdSchema.parse(artifactId);
  return transport.resolveUrl(
    `/api/v1/diagnostic-bundles/${encodeURIComponent(parsedBundleId)}/attachments/${encodeURIComponent(parsedArtifactId)}`,
  );
}

function artifactUrl(transport: DashboardTransport, artifactId: string): string {
  const parsedArtifactId = ArtifactIdSchema.parse(artifactId);
  return transport.resolveUrl(`/artifacts/v1/${encodeURIComponent(parsedArtifactId)}`);
}

async function readResumeCommandResult(transport: DashboardTransport, commandId: string, signal?: AbortSignal): Promise<ResumeCommandResultWire> {
  const path = `/api/v1/run-commands/${encodeURIComponent(commandId)}/resume-result`;
  const result = parseOrThrow(ResumeCommandResultWireSchema, `GET ${path}`, await transport.requestJson(path, signalInit(signal)));
  if (result.state === "recorded" && result.commandId !== commandId) {
    throw new DashboardClientError({ kind: "schema", code: "RESUME_COMMAND_IDENTITY_MISMATCH", message: `GET ${path}: resume result names another command` });
  }
  return result;
}

async function readRetryCommandResult(transport: DashboardTransport, commandId: string, target: RetryCommandTarget, signal?: AbortSignal): Promise<RetryCommandResultWire> {
  const path = `/api/v1/run-commands/${encodeURIComponent(commandId)}/retry-result`;
  const query = new URLSearchParams({ runId: target.runId, expectedVersion: String(target.expectedVersion) });
  const result = parseOrThrow(RetryCommandResultWireSchema, `GET ${path}`,
    await transport.requestJson(`${path}?${query.toString()}`, { cache: "no-store", signal }));
  if (result.state === "recorded" && (result.commandId !== commandId || result.target.runId !== target.runId
    || result.target.expectedVersion !== target.expectedVersion)) {
    throw new DashboardClientError({ kind: "schema", code: "RETRY_COMMAND_IDENTITY_MISMATCH", message: `GET ${path}: retry result names another command or source` });
  }
  return result;
}

export function createDetailQueries(transport: DashboardTransport): DetailQueries {
  const queries: DetailQueries = {
    runDetail: (runId, signal) => readRunDetail(transport, runId, signal),
    runPanels: (runIds, signal) => readRunPanels(transport, runIds, signal),
    runSection: (runId, section, page: RunSectionPage = {}) => readRunSection(transport, runId, section, page),
    searchRunLogs: (runId, query, signal) => searchRunLogs(transport, runId, query, signal),
    itemAttemptHistory: (runId, options) => readItemAttemptHistory(transport, runId, options),
    diagnosticBundleManifestUrl: bundleId => diagnosticBundleManifestUrl(transport, bundleId),
    diagnosticBundleAttachmentUrl: (bundleId, artifactId) => diagnosticBundleAttachmentUrl(transport, bundleId, artifactId),
    artifactUrl: artifactId => artifactUrl(transport, artifactId),
    resumeCommandResult: (commandId, signal) => readResumeCommandResult(transport, commandId, signal),
    retryCommandResult: (commandId, target, signal) => readRetryCommandResult(transport, commandId, target, signal),
  };
  return Object.freeze(queries);
}
