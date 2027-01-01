import type { ReactNode } from "react";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import type { SessionCommandBinding } from "./session-preview-contract.js";
import { SessionsView } from "./sessions-view.js";
import { SessionsContext, useSessionsState } from "./sessions-context.js";
import { useSessions, type SessionsHarness } from "./use-sessions.js";

export function SessionsProvider({ catalog, harness, binding, children }: { catalog: readonly WorkflowCatalogEntry[]; harness?: SessionsHarness; binding?: SessionCommandBinding; children: ReactNode }) {
  const sessions = useSessions({ catalog, ...(harness === undefined ? {} : { harness }), ...(binding === undefined ? {} : { binding }) });
  return <SessionsContext.Provider value={sessions}>{children}</SessionsContext.Provider>;
}

export function SessionPanel({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { data, addable, commands, bodyRef } = useSessionsState();
  return <SessionsView data={data} open={open} bodyRef={bodyRef} onOpenChange={onOpenChange} workflows={addable}
    idleCountdowns={commands.idleCountdowns} onControl={commands.control} operations={commands.operations} />;
}
