import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import type { SessionPreviewOperation, SessionPreviewRequest } from "./session-preview-contract.js";
import { sessionWorkerAuthorityKey, type SessionControl, type SessionsViewState } from "./sessions-view-model.js";

type Perform = (request: SessionPreviewRequest) => Promise<void>;

type AddContext = Readonly<{
  data: SessionsViewState;
  catalog: readonly WorkflowCatalogEntry[];
  operationsRef: Readonly<{ current: Readonly<Record<string, SessionPreviewOperation>> }>;
  ordinal: { current: number };
  perform: Perform;
}>;

export function requestControl(data: SessionsViewState, perform: Perform, target: string, action: SessionControl): void {
  if (data.state === "ready" && (data.stale || data.readOnlyReason !== undefined)) return;
  const worker = data.state === "ready" ? data.workers.find(item => item.id === target) : undefined;
  void perform({ id: crypto.randomUUID(), target, action, ...(worker?.authority === undefined ? {} : { authorityKey: sessionWorkerAuthorityKey(worker.authority) }) });
}

export function requestAdd(context: AddContext, workflow: string, count: number): void {
  const { data, catalog, operationsRef, ordinal, perform } = context;
  if (data.state === "ready" && (data.stale || data.readOnlyReason !== undefined)) return;
  if (!Number.isSafeInteger(count) || count < 1 || !catalog.some(item => item.id === workflow)) throw new Error("SESSION_ADD_INVALID");
  if (operationsRef.current.add?.state === "pending") return;
  const first = ordinal.current;
  ordinal.current += count;
  void perform({ id: crypto.randomUUID(), target: "add", action: "add", workflow, count, ordinal: first });
}
