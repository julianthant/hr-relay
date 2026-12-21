import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { WorkflowExplorerWire } from "../../models/dashboard/explorer.js";
import type { ExplorerReviewSpec } from "../../models/dashboard/explorer-review-spec.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, type ErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { ExplorerQueries } from "../client/queries/explorer-queries.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { useSettingsRead, type SettingsRead } from "./settings-read-model.js";

export type ExplorerWiringState =
  | Readonly<{ state: "idle" | "loading" }>
  | Readonly<{ state: "ready"; spec: ExplorerReviewSpec }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "refused"; failure: ErrorCatalogFailure; evidence: unknown; previous?: ExplorerReviewSpec }>;

const unavailableExplorerClient = {};

export function useExplorerWiring(client: Pick<ExplorerQueries, "workflowExplorer"> | undefined, workflowId: string | undefined, version?: number): Readonly<{
  state: ExplorerWiringState; retry: () => void; workflows: WorkflowExplorerWire["workflows"] | undefined; resource: SettingsRead<WorkflowExplorerWire>; reading: boolean;
}> {
  const descriptorHash = useDashboardCommandBinding()?.authority.epoch.bootstrap.descriptorHash;
  const resource = useSettingsRead<WorkflowExplorerWire>(client ?? unavailableExplorerClient, "explorer", { invalidation: "retain" });
  const result = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
  const readScope = useRef<AbortController | undefined>(undefined);
  const read = useCallback((refresh: boolean) => {
    const signal = readScope.current?.signal;
    if (client === undefined || signal === undefined) return;
    const generation = resource.stale();
    const fresh = refresh || resource.snapshot().state !== "loaded";
    void resource.read(requestSignal => client.workflowExplorer(requestSignal, { descriptorHash, refresh: fresh || resource.stale() !== generation }),
      "DASHBOARD_READ_FAILED", undefined, signal).catch(() => resource.snapshot());
  }, [client, descriptorHash, resource]);
  const retry = useCallback(() => read(true), [read]);
  const selected = workflowId !== undefined;
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    readScope.current = controller;
    read(false);
    return () => { readScope.current = undefined; controller.abort(); };
  }, [read, selected]);
  const held = result.value?.workflows.find(candidate => candidate.id === workflowId);
  const mismatched = held !== undefined && version !== undefined && held.version !== version;
  useEffect(() => {
    if (mismatched) retry();
  }, [mismatched, retry, version, workflowId]);
  const projected = useMemo((): ExplorerWiringState => {
    if (result.value === undefined) return { state: "loading" };
    if (held === undefined) return { state: "unavailable", reason: formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_WORKFLOW_UNAVAILABLE", {})).text };
    if (mismatched) return result.state === "loading" ? { state: "loading" } : { state: "refused", failure: createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" }), evidence: "explorer-catalog-version-mismatch" };
    return { state: "ready", spec: held.reviewSpec };
  }, [result.value, result.state, held, mismatched]);
  const state = ((): ExplorerWiringState => {
    if (workflowId === undefined) return { state: "idle" };
    if (client === undefined) return { state: "unavailable", reason: "Registered workflow data is unavailable because the dashboard client is not connected." };
    const previous = projected.state === "ready" ? { previous: projected.spec } : undefined;
    const refusal = result.state === "failed" ? result : result.state === "loading" ? result.refusal : undefined;
    return refusal !== undefined && (result.value === undefined || previous !== undefined)
      ? { state: "refused", failure: createErrorCatalogFailure("DASHBOARD_READ_FAILED", {}), evidence: refusal.error, ...previous } : projected;
  })();
  return { state, retry, workflows: result.value?.workflows, resource, reading: result.state === "loading" };
}
