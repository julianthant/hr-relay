import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToasts } from "../../ds/ui.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { requestAdd, requestControl } from "./session-preview-actions.js";
import type { SessionPreviewCommandPort, SessionPreviewOperation, SessionPreviewRequest, SessionPreviewResult } from "./session-preview-contract.js";
import { finishPending, performRequest, settleOperation, type PreviewDeps } from "./session-preview-settle.js";
import { useIdleSessionRefresh } from "./session-idle-model.js";
import type { SessionControl, SessionsViewState } from "./sessions-view-model.js";

type Source = Readonly<{ snapshot: object; scope: object; actorId: string; onRefused?: (problem: string) => void }>;
type ReadbackState = { key: object; data: SessionsViewState; removed: readonly string[] };
type Operations = Readonly<Record<string, SessionPreviewOperation>>;

function nextReadback(previous: ReadbackState, key: object, data: SessionsViewState, removal?: string): ReadbackState {
  const known = previous.key === key ? previous.removed : [];
  const removed = removal === undefined ? known : [...known, removal];
  return { key, removed, data: data.state === "ready" && removed.length > 0
    ? { ...data, workers: data.workers.filter(worker => !removed.includes(worker.id)) } : data };
}

function useReadbackData(initial: SessionsViewState, sourceKey: object) {
  const [readback, setReadback] = useState<ReadbackState>(() => ({ key: {}, data: initial, removed: [] }));
  const latestSource = useRef(sourceKey);
  latestSource.current = sourceKey;
  const acceptReadback = useCallback((key: object, request: SessionPreviewRequest, result: SessionPreviewResult) => {
    const data = result.data;
    if (data === undefined || key !== latestSource.current) return;
    const removal = request.action === "remove" && result.state === "confirmed" ? request.target : undefined;
    setReadback(previous => nextReadback(previous, key, data, removal));
  }, []);
  return { data: readback.key === sourceKey ? readback.data : initial, latestSource, acceptReadback };
}

function useScopeEpoch(scope: object) {
  const epoch = useRef<object>({});
  const identity = useRef(scope);
  const scopeChanged = identity.current !== scope;
  if (scopeChanged) { identity.current = scope; epoch.current = {}; }
  return { epoch, scopeChanged };
}

function useOperationStore(port: SessionPreviewCommandPort, scopeChanged: boolean) {
  const [operations, setOperations] = useState<Operations>(() => Object.fromEntries((port.retained?.() ?? []).map(operation => [operation.request.target, operation])));
  const operationsRef = useRef<Record<string, SessionPreviewOperation>>(operations);
  if (scopeChanged && Object.keys(operationsRef.current).length > 0) { operationsRef.current = {}; setOperations(operationsRef.current); }
  const retain = useCallback((operation: SessionPreviewOperation) => {
    operationsRef.current = { ...operationsRef.current, [operation.request.target]: operation };
    setOperations(operationsRef.current);
  }, []);
  const drop = useCallback((request: SessionPreviewRequest) => {
    if (operationsRef.current[request.target]?.request.id !== request.id) return;
    const next = { ...operationsRef.current };
    delete next[request.target];
    operationsRef.current = next;
    setOperations(next);
  }, []);
  return { operations, operationsRef, retain, drop };
}

export function useSessionPreviewCommands(initial: SessionsViewState, catalog: readonly WorkflowCatalogEntry[], port: SessionPreviewCommandPort, source?: Source) {
  const { data, latestSource, acceptReadback } = useReadbackData(initial, source?.snapshot ?? port);
  const { epoch, scopeChanged } = useScopeEpoch(source?.scope ?? port);
  const { operations, operationsRef, retain, drop } = useOperationStore(port, scopeChanged);
  const onRefused = useRef(source?.onRefused);
  onRefused.current = source?.onRefused;
  const live = useRef(true);
  const ordinal = useRef(5);
  const idle = useRef<PreviewDeps["idle"]["current"]>(undefined);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const deps = useMemo<PreviewDeps>(() => ({ port, epoch, live, latestSource, operationsRef, onRefused, idle, retain, drop, acceptReadback }),
    [port, epoch, latestSource, operationsRef, retain, drop, acceptReadback]);
  const settle = useCallback((request: SessionPreviewRequest, sent: SessionPreviewResult | undefined, attemptEpoch: object, snapshot: object) => settleOperation(deps, { request, sent, attemptEpoch, snapshot }), [deps]);
  useEffect(() => {
    for (const operation of Object.values(deps.operationsRef.current)) {
      if (operation.state !== "pending") continue;
      const pending = { operation, attemptEpoch: deps.epoch.current };
      const finish = (next?: SessionPreviewOperation) => finishPending(deps, settle, pending, next);
      void (port.afterSettled?.(operation.request) ?? Promise.resolve(undefined)).then(finish, () => finish());
    }
  }, [port, deps, settle]);
  const perform = useCallback((request: SessionPreviewRequest) => performRequest(deps, settle, request), [deps, settle]);
  const keepAlive = useIdleSessionRefresh(data, operations, perform);
  idle.current = keepAlive.confirmed;
  return { data, operations, idleCountdowns: keepAlive.countdowns,
    control: (target: string, action: SessionControl) => requestControl(data, perform, target, action),
    add: (workflow: string, count: number) => requestAdd({ data, catalog, operations: operationsRef, ordinal, perform }, workflow, count),
  };
}

export function useSessionAddFeedback(operation?: SessionPreviewOperation) {
  const { toast } = useToasts();
  useEffect(() => {
    if (operation?.state === "confirmed") toast({ tone: "success", title: operation.message });
    if (operation?.state === "refused") toast({ tone: "danger", title: "Couldn't add workers", description: operation.message, duration: 6000 });
  }, [operation, toast]);
}
