import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ToastContext, toastSentence, type ToastContextValue } from "../../ds/primitives/toast-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { requestAdd, requestControl } from "./session-preview-actions.js";
import type { SessionPreviewCommandPort, SessionPreviewOperation, SessionPreviewRequest, SessionPreviewResult } from "./session-preview-contract.js";
import { finishPending, performRequest, type PreviewDeps } from "./session-preview-settle.js";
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
  if (scopeChanged) {
    identity.current = scope;
    epoch.current = {};
  }
  return { epoch, scopeChanged };
}

function showAddFeedback(toast: ToastContextValue["toast"], operation: SessionPreviewOperation) {
  if (operation.state === "confirmed") toast({ tone: "success", title: operation.message });
  if (operation.state === "refused") toast({ tone: "danger", duration: 6000,
    title: operation.code === "COMMAND_REFUSED" ? "Could not add workers" : toastSentence(operation.message, "Could not add workers") });
}

function useOperationStore(port: SessionPreviewCommandPort, scopeChanged: boolean) {
  const toast = useContext(ToastContext)?.toast;
  const latestToast = useRef(toast);
  latestToast.current = toast;
  const [operations, setOperations] = useState<Operations>(() => Object.fromEntries((port.retained?.() ?? []).map(operation => [operation.request.target, operation])));
  const operationsRef = useRef<Record<string, SessionPreviewOperation>>(operations);
  if (scopeChanged && Object.keys(operationsRef.current).length > 0) { operationsRef.current = {}; setOperations(operationsRef.current); }
  const retain = useCallback((operation: SessionPreviewOperation) => {
    const { request } = operation;
    const previous = operationsRef.current[request.target];
    operationsRef.current = { ...operationsRef.current, [request.target]: operation };
    setOperations(operationsRef.current);
    if (request.action === "add" && previous?.state === "pending" && previous.request.id === request.id && latestToast.current) {
      showAddFeedback(latestToast.current, operation);
    }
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

export function useSessionPreviewCommands(initial: SessionsViewState, catalog: readonly WorkflowCatalogEntry[], port: SessionPreviewCommandPort,
  { source, idleRefreshActive = true }: Readonly<{ source?: Source; idleRefreshActive?: boolean }> = {}) {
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
  useEffect(() => {
    for (const operation of Object.values(deps.operationsRef.current)) {
      if (operation.state !== "pending") continue;
      const { request } = operation;
      const attemptEpoch = deps.epoch.current;
      const finish = (next?: SessionPreviewOperation) => finishPending(deps, request, attemptEpoch, next);
      void (deps.port.afterSettled?.(request) ?? Promise.resolve(undefined)).then(finish, () => finish());
    }
  }, [deps]);
  const perform = useCallback((request: SessionPreviewRequest) => performRequest(deps, request), [deps]);
  const keepAlive = useIdleSessionRefresh(data, operations, perform, { active: idleRefreshActive });
  idle.current = keepAlive.confirmed;
  return { data, operations, idleCountdowns: keepAlive.countdowns,
    control: (target: string, action: SessionControl) => requestControl(data, perform, target, action),
    add: (workflow: string, count: number) => requestAdd({ data, catalog, operationsRef, ordinal, perform }, workflow, count),
  };
}
