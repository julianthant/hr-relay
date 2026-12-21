import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { WorkflowExplorerWire } from "../../models/dashboard/explorer.js";
import type { ExplorerReviewSpec } from "../../models/dashboard/explorer-review-spec.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, type ErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { ExplorerQueries } from "../client/queries/explorer-queries.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { useSettingsRead, type RetainedRead, type SettingsRead } from "./settings-read-model.js";

export type ExplorerWiringState =
  | Readonly<{ state: "idle" | "loading" }>
  | Readonly<{ state: "ready"; spec: ExplorerReviewSpec }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "refused"; failure: ErrorCatalogFailure; evidence: unknown; previous?: ExplorerReviewSpec }>;

const unavailableExplorerClient = {};

function projectDefinition(result: RetainedRead<WorkflowExplorerWire>, held: WorkflowExplorerWire["workflows"][number] | undefined, mismatched: boolean, refreshingMismatch: boolean): ExplorerWiringState {
  if (mismatched) return refreshingMismatch ? { state: "loading" } : {
    state: "refused", failure: createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" }), evidence: "explorer-catalog-version-mismatch",
  };
  if (held === undefined && result.value !== undefined) return {
    state: "unavailable", reason: formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_WORKFLOW_UNAVAILABLE", {})).text,
  };
  const refusal = result.state === "failed" ? result : result.state === "loading" ? result.refusal : undefined;
  if (refusal !== undefined) return {
    state: "refused", failure: createErrorCatalogFailure("DASHBOARD_READ_FAILED", {}), evidence: refusal.error,
    ...(held === undefined ? {} : { previous: held.reviewSpec }),
  };
  return held === undefined ? { state: "loading" } : { state: "ready", spec: held.reviewSpec };
}

function refreshMismatch(resource: SettingsRead<WorkflowExplorerWire>, retry: () => Promise<unknown> | undefined) {
  const settled = resource.snapshot();
  const pending = retry();
  if (settled.state !== "loaded" || resource.snapshot() !== settled || pending === undefined) return;
  let current = true;
  void pending.then(() => {
    if (current && resource.snapshot() === settled) void retry();
  });
  return () => { current = false; };
}

export function useExplorerWiring(client: Pick<ExplorerQueries, "workflowExplorer"> | undefined, workflowId: string | undefined, version?: number): Readonly<{
  state: ExplorerWiringState; retry: () => void; workflows: WorkflowExplorerWire["workflows"] | undefined; resource: SettingsRead<WorkflowExplorerWire>; reading: boolean;
}> {
  const descriptorHash = useDashboardCommandBinding()?.authority.epoch.bootstrap.descriptorHash;
  const resource = useSettingsRead<WorkflowExplorerWire>(client ?? unavailableExplorerClient, "explorer", { invalidation: "retain" });
  const result = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
  const [requestedRefresh, setRequestedRefresh] = useState<RetainedRead<WorkflowExplorerWire>>();
  const readScope = useRef<AbortController | undefined>(undefined);
  if (requestedRefresh !== undefined && requestedRefresh !== result) setRequestedRefresh(undefined);
  const read = useCallback((refresh: boolean) => {
    const signal = readScope.current?.signal;
    if (client === undefined || signal === undefined) return;
    const generation = resource.stale();
    const fresh = refresh || resource.snapshot().state !== "loaded";
    return resource.read(requestSignal => client.workflowExplorer(requestSignal, { descriptorHash, refresh: fresh || resource.stale() !== generation }),
      "DASHBOARD_READ_FAILED", undefined, signal).catch(() => resource.snapshot());
  }, [client, descriptorHash, resource]);
  const retry = useCallback(() => {
    const before = resource.snapshot();
    const pending = read(true);
    const after = resource.snapshot();
    if (after !== before && after.state === "loading") setRequestedRefresh(after);
    return pending;
  }, [read, resource]);
  const selected = workflowId !== undefined;
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    readScope.current = controller;
    void read(false);
    return () => { readScope.current = undefined; controller.abort(); };
  }, [read, selected]);
  const held = result.value?.workflows.find(candidate => candidate.id === workflowId);
  const mismatched = held !== undefined && version !== undefined && held.version !== version;
  useEffect(() => {
    if (mismatched) return refreshMismatch(resource, retry);
  }, [mismatched, resource, retry, version, workflowId]);
  const state = ((): ExplorerWiringState => {
    if (workflowId === undefined) return { state: "idle" };
    if (client === undefined) return { state: "unavailable", reason: "Registered workflow data is unavailable because the dashboard client is not connected." };
    return projectDefinition(result, held, mismatched, requestedRefresh === result);
  })();
  return { state, retry, workflows: result.value?.workflows, resource, reading: result.state === "loading" };
}
