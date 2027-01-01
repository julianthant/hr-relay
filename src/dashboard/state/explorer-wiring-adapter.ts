import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkflowExplorerWire } from "../../models/dashboard/explorer.js";
import type { ExplorerReviewSpec } from "../../models/dashboard/explorer-review-spec.js";
import { createErrorCatalogFailure, type ErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { ExplorerQueries } from "../client/queries/explorer-queries.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { useSettingsRead, type RetainedRead, type SettingsRead } from "./settings-read-model.js";

export type ExplorerWiringState =
  | Readonly<{ state: "idle" | "loading" }>
  | Readonly<{ state: "ready"; spec: ExplorerReviewSpec }>
  | Readonly<{ state: "unavailable"; title: string }>
  | Readonly<{ state: "refused"; failure: ErrorCatalogFailure; evidence: unknown; previous?: ExplorerReviewSpec }>;

const unavailableExplorerClient = {};

function projectDefinition(result: RetainedRead<WorkflowExplorerWire>, held: WorkflowExplorerWire["workflows"][number] | undefined, mismatched: boolean, requested: boolean): ExplorerWiringState {
  if (mismatched) return requested ? { state: "loading" } : {
    state: "refused", failure: createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" }), evidence: "explorer-catalog-version-mismatch",
  };
  if (held === undefined && result.value !== undefined) return {
    state: "unavailable", title: "Workflow unavailable",
  };
  const refusal = result.state === "failed" ? result : result.state === "loading" ? result.refusal : undefined;
  if (refusal !== undefined && !requested) return {
    state: "refused", failure: createErrorCatalogFailure("DASHBOARD_READ_FAILED", {}), evidence: refusal.error,
    ...(held === undefined ? {} : { previous: held.reviewSpec }),
  };
  return held === undefined ? { state: "loading" } : { state: "ready", spec: held.reviewSpec };
}

type ExplorerResource = SettingsRead<WorkflowExplorerWire>;
type ReadExplorer = (signal: AbortSignal, refresh: boolean) => Promise<unknown>;

const deferredReads = new WeakSet<RetainedRead<WorkflowExplorerWire>>();
const mountedReaders = new WeakMap<ExplorerResource, ReturnType<typeof createExplorerOwner>>();

function explorerWake(refresh: () => void) {
  const mismatches = new Set<() => void>();
  let listening = false;
  let reset = false;
  function clear() {
    if (listening) document.removeEventListener("visibilitychange", wake);
    listening = false;
    mismatches.clear();
    reset = false;
  }
  function wake() {
    if (!reset && !mismatches.size) return;
    if (document.visibilityState === "hidden") {
      if (!listening) document.addEventListener("visibilitychange", wake);
      listening = true;
      return;
    }
    const retry = mismatches.values().next().value;
    clear();
    if (retry) retry();
    else refresh();
  }
  return {
    clear,
    invalidate() {
      reset = true;
      wake();
    },
    defer: (retry: () => void) => {
      mismatches.add(retry);
      wake();
      return () => {
        mismatches.delete(retry);
        if (!reset && !mismatches.size) clear();
      };
    },
  };
}

function createExplorerOwner(resource: ExplorerResource, read: ReadExplorer) {
  let controller = new AbortController();
  let generation = resource.stale();
  const wake = explorerWake(() => read(controller.signal, true));
  const unsubscribe = resource.subscribe(() => {
    if (generation === resource.stale()) return;
    generation = resource.stale();
    controller.abort();
    controller = new AbortController();
    deferredReads.add(resource.snapshot());
    wake.invalidate();
  });
  const retained = resource.snapshot();
  void read(controller.signal, retained.state !== "loaded");
  const reopening = retained.state === "loaded" ? resource.snapshot() : undefined;
  return {
    readers: 0, reopening,
    defer: wake.defer,
    retry: () => {
      wake.clear();
      return read(controller.signal, true);
    },
    dispose() {
      wake.clear();
      controller.abort();
      unsubscribe();
    },
  };
}

function mountExplorer(resource: ExplorerResource, read: ReadExplorer) {
  const owner = mountedReaders.get(resource) ?? createExplorerOwner(resource, read);
  mountedReaders.set(resource, owner);
  owner.readers += 1;
  return {
    reopening: owner.reopening,
    defer: owner.defer,
    retry: owner.retry,
    dispose() {
      owner.readers -= 1;
      if (owner.readers !== 0) return;
      mountedReaders.delete(resource);
      owner.dispose();
    },
  };
}

function refreshMismatch(owner: ReturnType<typeof mountExplorer>, resource: ExplorerResource, retry: () => Promise<unknown> | undefined) {
  let current = true;
  let cancel = owner.defer(() => {
    const settled = resource.snapshot();
    const pending = retry();
    if (resource.snapshot() !== settled) return;
    if (settled.state !== "loaded" && settled !== owner.reopening) return;
    void pending?.then(() => {
      const result = resource.snapshot();
      const cached = settled === owner.reopening && result.state === "loaded" && result.value === settled.value;
      if (current && (result === settled || cached)) cancel = owner.defer(retry);
    });
  });
  return () => {
    current = false;
    cancel();
  };
}

export function useExplorerWiring(client: Pick<ExplorerQueries, "workflowExplorer"> | undefined, workflowId: string | undefined, version?: number): Readonly<{
  state: ExplorerWiringState; retry: () => void; workflows: WorkflowExplorerWire["workflows"] | undefined; resource: ExplorerResource; reading: boolean; deferred: boolean;
}> {
  const descriptorHash = useDashboardCommandBinding()?.authority.epoch.bootstrap.descriptorHash;
  const resource = useSettingsRead<WorkflowExplorerWire>(client ?? unavailableExplorerClient, "explorer", { invalidation: "retain-deferred", shared: true });
  const result = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
  const [requestedRefresh, setRequestedRefresh] = useState<RetainedRead<WorkflowExplorerWire>>();
  const selected = workflowId !== undefined;
  const selection = useMemo(() => ({ resource, workflowId, version }), [resource, workflowId, version]);
  const owner = useRef<{ mounted: ReturnType<typeof mountExplorer>; selection?: typeof selection } | undefined>(undefined);
  if (requestedRefresh !== undefined && requestedRefresh !== result) setRequestedRefresh(undefined);
  const retry = useCallback(() => {
    if (owner.current?.selection !== selection) return;
    const before = selection.resource.snapshot();
    const pending = owner.current.mounted.retry();
    const after = selection.resource.snapshot();
    if (after !== before && after.state === "loading") setRequestedRefresh(after);
    return pending;
  }, [selection]);
  useEffect(() => {
    if (!selected || client === undefined) return;
    const mounted = mountExplorer(resource, (signal, refresh) =>
      resource.read(requestSignal => client.workflowExplorer(requestSignal, { descriptorHash, refresh }),
        "DASHBOARD_READ_FAILED", undefined, signal).catch(() => resource.snapshot()));
    owner.current = { mounted };
    return () => {
      owner.current = undefined;
      mounted.dispose();
    };
  }, [client, descriptorHash, resource, selected]);
  const held = result.value?.workflows.find(candidate => candidate.id === workflowId);
  const mismatched = held !== undefined && version !== undefined && held.version !== version;
  useEffect(() => {
    if (!owner.current) return;
    owner.current.selection = selection;
    if (mismatched) return refreshMismatch(owner.current.mounted, resource, retry);
  }, [mismatched, resource, retry, selection]);
  const state = ((): ExplorerWiringState => {
    if (workflowId === undefined) return { state: "idle" };
    if (client === undefined) return { state: "unavailable", title: "Relay is not connected" };
    return projectDefinition(result, held, mismatched, requestedRefresh === result);
  })();
  return { state, retry, workflows: result.value?.workflows, resource, reading: result.state === "loading", deferred: deferredReads.has(result) };
}
