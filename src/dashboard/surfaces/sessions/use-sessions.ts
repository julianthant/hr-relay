import { useContext, useMemo, useRef, useState } from "react";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { createSessionPreviewPort } from "./session-preview-port.js";
import { useSessionPreviewCommands } from "./session-preview-command-model.js";
import type { SessionCommandBinding, SessionPreviewCommandPort } from "./session-preview-contract.js";
import { sessionsFromDay, sessionsUnavailable, type SessionsViewState } from "./sessions-view-model.js";
import { DashboardAccessContext } from "../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../state/dashboard-access-model.js";
import { toastSentence, useToasts } from "../../ds/primitives/toast-model.js";

export type SessionsHarness = (catalog: readonly WorkflowCatalogEntry[]) => Readonly<{ initial: SessionsViewState; port: SessionPreviewCommandPort }>;

function useHeldDay(binding: SessionCommandBinding | undefined) {
  const day = binding?.dayState.day;
  const [heldDay, setHeldDay] = useState(day?.state === "loaded" ? day.value : undefined);
  if (day?.state === "loaded" && day.value !== heldDay) setHeldDay(day.value);
  const shownDay = day?.state === "loaded" ? day.value : day?.state === "loading" ? heldDay : undefined;
  return { day, shownDay, stale: day?.state !== "loaded" };
}

function namedSessions(data: SessionsViewState, catalog: readonly WorkflowCatalogEntry[]): SessionsViewState {
  if (data.state !== "ready") return data;
  const workers = [];
  for (const worker of data.workers) {
    const registration = catalog.find(entry => entry.id === worker.workflowId);
    if (registration === undefined) return sessionsUnavailable({ code: "SESSION_WORKFLOW_UNREGISTERED", workflowId: worker.workflowId });
    workers.push({ ...worker, workflow: registration.label });
  }
  return { ...data, workers };
}

export function useSessions({ catalog, harness, binding }: { catalog: readonly WorkflowCatalogEntry[]; harness?: SessionsHarness; binding?: SessionCommandBinding }) {
  const { toast } = useToasts();
  const access = useContext(DashboardAccessContext);
  const [body, bodyRef] = useState<HTMLDivElement | null>(null);
  const harnessed = useMemo(() => harness?.(catalog), [harness, catalog]);
  const { day, shownDay, stale } = useHeldDay(binding);
  const initial = useMemo((): SessionsViewState => {
    if (harnessed) return harnessed.initial;
    if (binding === undefined) return sessionsUnavailable();
    if (shownDay !== undefined) {
      const sessions = sessionsFromDay(shownDay, catalog, binding.now());
      if (sessions.state !== "ready") return sessions;
      const readOnlyReason = access === "installed" ? undefined : READ_ONLY_REASONS[access];
      return { ...sessions, ...(stale ? { stale: true } : {}), ...(readOnlyReason === undefined ? {} : { readOnlyReason }) };
    }
    return day?.state === "failed" ? sessionsUnavailable(day.error) : { state: "loading" };
  }, [harnessed, binding, shownDay, stale, catalog, day, access]);
  const current = useMemo(() => ({ binding: access === "installed" ? binding : undefined, catalog }), [binding, catalog, access]);
  const currentRef = useRef(current); currentRef.current = current;
  const servedPort = useMemo(() => createSessionPreviewPort(() => currentRef.current), []);
  const scope = useMemo(() => ({ scope: binding?.scope, workflowId: binding?.workflowId, access }), [binding?.scope, binding?.workflowId, access]);
  const source = binding === undefined || harnessed ? undefined : { snapshot: binding.dayState.day, scope, actorId: binding.scope.actorId,
    onRefused: (problem: string) => toast({ tone: "danger", title: toastSentence(problem, "Could not change this worker"), duration: 6000 }) };
  const commands = useSessionPreviewCommands(initial, catalog, harnessed ? harnessed.port : servedPort, { idleRefreshActive: body !== null,
    ...(source === undefined ? {} : { source }) });
  const data = commands.data;
  const addable = useMemo(() => catalog.filter(entry => entry.served !== undefined && entry.launch.state === "served"), [catalog]);
  const display = useMemo(() => namedSessions(data, catalog), [data, catalog]);
  return { data: display, addable, commands, bodyRef };
}
export type Sessions = ReturnType<typeof useSessions>;
