import { readBack } from "../../app/commands/command-readback.js";
import { toastSentence } from "../../ds/primitives/toast-model.js";
import { FAILED, UNPROVEN, label, type SessionPreviewOperation, type SessionPreviewCommandPort, type SessionPreviewRequest, type SessionPreviewResult } from "./session-preview-contract.js";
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

type Origin = Readonly<{ attemptEpoch: object; snapshot: object }>;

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

function refusedWords({ action }: SessionPreviewRequest, { code, message }: Exclude<SessionPreviewResult, { state: "confirmed" }>): string {
  return code === "COMMAND_REFUSED" || action === "retry" ? FAILED[action] : toastSentence(message, FAILED[action]);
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
  if (proven === undefined) {
    deps.onRefused.current?.(UNPROVEN[request.action]);
    return;
  }
  deps.onRefused.current?.(refusedWords(request, proven));
}

async function settleOperation(deps: PreviewDeps, request: SessionPreviewRequest, sent: SessionPreviewResult | undefined, { attemptEpoch, snapshot }: Origin): Promise<void> {
  const answered = proves(request, sent);
  const checked = answered ? { result: sent, snapshot } : await checkedResult(deps, request);
  if (!proves(request, checked?.result)) await abandonUnproven(deps, request, attemptEpoch);
  if (!holdsOperation(deps, request)) return;
  if (attemptEpoch !== deps.epoch.current) {
    deps.drop(request);
    return;
  }
  const proven = checked !== undefined && proves(request, checked.result) ? checked.result : undefined;
  if (proven !== undefined && checked !== undefined) deps.acceptReadback(checked.snapshot, request, proven);
  applyProven(deps, request, proven, answered);
}

export function finishPending(deps: PreviewDeps, request: SessionPreviewRequest, attemptEpoch: object, next?: SessionPreviewOperation): void {
  if (!holdsOperation(deps, request)) return;
  if (next?.state === "refused" && request.action === "remove") {
    deps.drop(request);
    deps.onRefused.current?.(toastSentence(next.message, FAILED.remove));
    return;
  }
  if (next?.state === "confirmed" || next?.state === "refused") {
    deps.retain(next);
    return;
  }
  void settleOperation(deps, request, undefined, { attemptEpoch, snapshot: deps.latestSource.current });
}

export async function performRequest(deps: PreviewDeps, request: SessionPreviewRequest): Promise<void> {
  if (deps.operationsRef.current[request.target]?.state === "pending") return;
  deps.retain({ request, state: "pending", message: `${request.action === "add" ? "Adding workers" : `${label(request)} requested`}…` });
  const origin = { attemptEpoch: deps.epoch.current, snapshot: deps.latestSource.current };
  let result: SessionPreviewResult;
  try { result = await deps.port.send(request); } catch {
    result = { id: request.id, state: "uncertain", message: FAILED[request.action] };
  }
  await settleOperation(deps, request, result, origin);
}
