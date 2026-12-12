import { readBack } from "../../app/commands/command-readback.js";
import { FAILED, label, type SessionPreviewOperation, type SessionPreviewCommandPort, type SessionPreviewRequest, type SessionPreviewResult } from "./session-preview-contract.js";
import type { SessionsViewState } from "./sessions-view-model.js";

type Ref<T> = { current: T };
type Operations = Record<string, SessionPreviewOperation>;
type Checked = Readonly<{ result: SessionPreviewResult | undefined; snapshot: object }>;

export type PreviewDeps = Readonly<{
  port: SessionPreviewCommandPort;
  epoch: Ref<object>;
  live: Ref<boolean>;
  latestSource: Ref<object>;
  operationsRef: Ref<Operations>;
  onRefused: Ref<((problem: string) => void) | undefined>;
  idle: Ref<((request: SessionPreviewRequest, data?: SessionsViewState) => void) | undefined>;
  retain: (operation: SessionPreviewOperation) => void;
  drop: (request: SessionPreviewRequest) => void;
  acceptReadback: (key: object, request: SessionPreviewRequest, result: SessionPreviewResult) => void;
}>;

type SettleAttempt = Readonly<{ request: SessionPreviewRequest; sent: SessionPreviewResult | undefined; attemptEpoch: object; snapshot: object }>;
type Settle = (request: SessionPreviewRequest, sent: SessionPreviewResult | undefined, attemptEpoch: object, snapshot: object) => Promise<void>;

function proves(request: SessionPreviewRequest, result: SessionPreviewResult | undefined): result is SessionPreviewResult {
  return result !== undefined && result.id === request.id
    && (result.state === "confirmed" || result.state === "refused" && typeof result.message === "string");
}

const holdsOperation = (deps: PreviewDeps, request: SessionPreviewRequest) => deps.live.current && deps.operationsRef.current[request.target]?.request.id === request.id;

async function checkedResult(deps: PreviewDeps, request: SessionPreviewRequest): Promise<Checked | undefined> {
  return readBack(async signal => {
    const readSnapshot = deps.latestSource.current;
    return { result: await deps.port.check(request, signal), snapshot: readSnapshot };
  }, ({ result }) => proves(request, result));
}

async function abandonUnproven(deps: PreviewDeps, request: SessionPreviewRequest, attemptEpoch: object): Promise<void> {
  await deps.port.abandon?.(request).catch((cause: unknown) => {
    if (attemptEpoch === deps.epoch.current) window.reportError(cause);
  });
}

function applyProven(deps: PreviewDeps, request: SessionPreviewRequest, proven: SessionPreviewResult | undefined, answered: boolean): void {
  if (proven?.state === "confirmed") {
    if (request.action === "refresh") deps.idle.current?.(request, proven.data);
    if (answered) deps.retain({ request, state: "confirmed", message: request.action === "add" ? "Workers added" : `${label(request)} confirmed` });
    else deps.drop(request);
    return;
  }
  if (proven?.state === "refused" && answered && request.action !== "remove") {
    deps.retain({ request, state: "refused", message: proven.message, code: proven.code });
    return;
  }
  deps.drop(request);
  deps.onRefused.current?.(proven === undefined || request.action === "retry" ? FAILED[request.action] : proven.message);
}

export async function settleOperation(deps: PreviewDeps, attempt: SettleAttempt): Promise<void> {
  const { request, sent, attemptEpoch, snapshot } = attempt;
  const answered = proves(request, sent);
  const checked = answered ? { result: sent, snapshot } : await checkedResult(deps, request);
  if (!proves(request, checked?.result)) await abandonUnproven(deps, request, attemptEpoch);
  if (!holdsOperation(deps, request)) return;
  if (attemptEpoch !== deps.epoch.current) { deps.drop(request); return; }
  const proven = checked !== undefined && proves(request, checked.result) ? checked.result : undefined;
  if (proven !== undefined && checked !== undefined) deps.acceptReadback(checked.snapshot, request, proven);
  applyProven(deps, request, proven, answered);
}

export function finishPending(deps: PreviewDeps, settle: Settle, pending: Readonly<{ operation: SessionPreviewOperation; attemptEpoch: object }>, next?: SessionPreviewOperation): void {
  const { operation, attemptEpoch } = pending;
  if (!holdsOperation(deps, operation.request)) return;
  if (next?.state === "refused" && operation.request.action === "remove") { deps.drop(operation.request); deps.onRefused.current?.(next.message); return; }
  if (next?.state === "confirmed" || next?.state === "refused") { deps.retain(next); return; }
  void settle(operation.request, undefined, attemptEpoch, deps.latestSource.current);
}

export async function performRequest(deps: PreviewDeps, settle: Settle, request: SessionPreviewRequest): Promise<void> {
  if (deps.operationsRef.current[request.target]?.state === "pending") return;
  deps.retain({ request, state: "pending", message: `${request.action === "add" ? "Adding workers" : `${label(request)} requested`}…` });
  const attemptEpoch = deps.epoch.current;
  const snapshot = deps.latestSource.current;
  let result: SessionPreviewResult;
  try { result = await deps.port.send(request); } catch {
    result = { id: request.id, state: "uncertain", message: FAILED[request.action] };
  }
  await settle(request, result, attemptEpoch, snapshot);
}
