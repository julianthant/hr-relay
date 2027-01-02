import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { CommandRequest, DashboardCommandRequest } from "../../rules/commands/commands.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import { ContactAddressDraftIncomplete } from "../surfaces/run-detail/review/review-contact-address.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { bindReviewOwner, oweRowRefresh, publishReview, reviewMemory, watchReviewRow, type ReviewCapture, type ReviewMemory } from "./ocr-review-command-state.js";
import { acceptConfirmedReview, approvalRequest, draftRequest, reviewAttemptState, sendableDraft } from "./review-draft.js";
import { reviewActions, reviewControls, reviewFacts, servedRunRevision, type ReviewState } from "./review-edit.js";
import { sameOcrIntent, verifyOcrReviewEffect } from "./review-effect.js";
import { readRunReview, rememberReview, rememberedReview, reviewRefusal } from "./review-read.js";

export { reviewAttemptState, verifyOcrReviewEffect };

type ReviewScope = Readonly<{ client: DashboardClient; runId: string; epoch: object | undefined; actor: string | undefined; day: string | undefined }>;

function sameReviewScope(left: ReviewScope, right: ReviewScope): boolean {
  return left.client === right.client && left.runId === right.runId && left.epoch === right.epoch && left.actor === right.actor && left.day === right.day;
}

function hostedReviewKey(day: DashboardCommandBinding["authority"]["dayState"]["day"] | undefined, runId: string): string {
  if (day?.state !== "loaded") return "";
  return day.value.queueSurfaces
    .filter(surface => surface.parent?.runId === runId && surface.parent.visibility !== "inline" && surface.availableSections.includes("review"))
    .map(surface => `${surface.runId}@${String(surface.rowRevision)}`).join(",");
}

function reviewAuthority(binding: DashboardCommandBinding | undefined): Pick<ReviewScope, "epoch" | "actor" | "day"> {
  return { epoch: binding?.authority.epoch, actor: binding?.scope.actorId, day: binding?.authority.day };
}

function useReviewRequest(client: DashboardClient, { row, workflowLabel }: LogSelection, binding: DashboardCommandBinding | undefined, read: number) {
  const { epoch, actor, day } = reviewAuthority(binding), served = binding?.authority.dayState;
  const dayRequest = served?.request, dayState = served?.day.state;
  const hostedKey = hostedReviewKey(served?.day, row.runId);
  return useMemo(() => ({ client, selection: { row, workflowLabel }, hostedRunIds: hostedKey === "" ? [] : hostedKey.split(",").map(key => key.split("@")[0]),
    runId: row.runId, epoch, actor, day, dayRequest, dayState, read }),
  [client, row, workflowLabel, hostedKey, epoch, actor, day, dayRequest, dayState, read]);
}

function useRunReview(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined): ReviewState & { reread: () => void } {
  const [read, setRead] = useState(0);
  const reread = useCallback(() => setRead(count => count + 1), []);
  const request = useReviewRequest(client, selection, binding, read);
  const current = useRef(request);
  current.current = request;
  const remembered = rememberedReview(client, selection);
  const [settled, setSettled] = useState<{ request: typeof request; value: ReviewState }>({ request, value: remembered === undefined ? { state: "loading" } : { state: "loading", page: remembered } });
  useEffect(() => {
    if (request.dayState !== undefined && request.dayState !== "loaded") return;
    const controller = new AbortController();
    const owns = () => current.current === request && !controller.signal.aborted;
    void readRunReview(client, request.selection, controller.signal, request.hostedRunIds).then(page => {
      if (!owns()) return;
      rememberReview(client, request.selection, page);
      setSettled({ request, value: { state: "loaded", page } });
    }, (cause: unknown) => {
      if (!owns()) return;
      controller.abort();
      setSettled(previous => ({ request, value: { state: "failed", refusal: reviewRefusal(cause),
        ...(sameReviewScope(previous.request, request) && previous.value.page ? { page: previous.value.page } : {}) } }));
    });
    return () => controller.abort();
  }, [client, request]);
  if (settled.request === request) return { ...settled.value, reread };
  const page = (sameReviewScope(settled.request, request) ? settled.value.page : undefined) ?? remembered;
  return { state: "loading", reread, ...(page === undefined ? {} : { page }) };
}

function watchConfirmedRow(client: DashboardClient, memory: ReviewMemory, actedOn: number | undefined): void {
  const dayState = memory.binding?.authority.dayState;
  if (actedOn === undefined || dayState === undefined) return;
  watchReviewRow(memory, dayState, () => resumeReviewSave(client, memory));
  oweRowRefresh(memory, actedOn);
}

type ReviewSend = { client: DashboardClient; memory: ReviewMemory; request: CommandRequest; captured?: ReviewCapture; check?: boolean };

function executeReview({ client, request, check }: ReviewSend, { executor, scope }: DashboardCommandBinding): Promise<CommandOutcome> {
  const options = { scope, readback: (input: DashboardCommandRequest) => verifyOcrReviewEffect(client, input) };
  if (check !== true) return executor.execute(request, options);
  return executor.check(request.commandId, { ...options, observe: async input => {
    if (!(input.family === "ocr-review" || input.family === "gate")) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
    const result = await client.ocrCommandResult(input.target.runId, input.commandId);
    return result.state === "recorded" && sameOcrIntent(result.request, input) ? result.result : undefined;
  } });
}

async function sendReviewCommand(send: ReviewSend): Promise<void> {
  const { client, memory, request, captured, check } = send;
  const start = memory.binding;
  if (start === undefined || start.scope.readOnlyReason !== undefined || start.scope.client !== client || memory.attempt?.state === "pending") return;
  const served = start.authority.dayState.queueRowRevision(memory.runId), actedOn = check ? memory.attempt?.actedOn ?? served : served;
  memory.attempt = { actedOn, request, captured, state: "pending", text: "Pending" };
  publishReview(memory);
  const settled = await executeReview(send, start);
  const outcome = settled.kind === "confirmed" ? acceptConfirmedReview(memory, request, captured, settled) : settled;
  if (outcome.kind !== "confirmed") memory.attempt = { actedOn, request, captured, state: reviewAttemptState(outcome), text: outcome.feedback.text };
  if (settled.kind === "confirmed") watchConfirmedRow(client, memory, actedOn);
  publishReview(memory);
  if (memory.listeners.size > 0) memory.binding?.feedback(outcome);
  resumeReviewSave(client, memory);
}

function saveReviewDraft(client: DashboardClient, memory: ReviewMemory): void {
  const sendable = sendableDraft(client, memory);
  if (sendable === undefined) return;
  let prepared: ReturnType<typeof draftRequest>;
  try { prepared = draftRequest(sendable); }
  catch (error) {
    memory.attempt = error instanceof ContactAddressDraftIncomplete ? { state: "editing", text: error.prompt }
      : { state: "refused", text: formatErrorCatalogFailure(createErrorCatalogFailure("OCR_REVIEW_REFUSED", {})).text };
    publishReview(memory);
    return;
  }
  void sendReviewCommand({ client, memory, ...prepared });
}

function flushReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  clearTimeout(memory.saveTimer);
  memory.saveTimer = undefined;
  saveReviewDraft(client, memory);
  memory.prune();
}

function resumeReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  if (memory.saveTimer === undefined && sendableDraft(client, memory) !== undefined) scheduleReviewSave(client, memory);
}

function scheduleReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  clearTimeout(memory.saveTimer);
  if (memory.binding !== undefined) watchReviewRow(memory, memory.binding.authority.dayState, () => resumeReviewSave(client, memory));
  const delay = memory.draft !== undefined && Object.keys(memory.draft.fields).length > 0 ? 400 : 0;
  memory.saveTimer = setTimeout(() => flushReviewSave(client, memory), delay);
}

export const followReviewBinding = (client: DashboardClient, binding: DashboardCommandBinding): void =>
  bindReviewOwner({ client, epoch: binding.authority.epoch, actor: binding.scope.actorId, day: binding.authority.day }, binding, owned => resumeReviewSave(client, owned));

export function useOcrReviewEditor(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined) {
  const resource = useRunReview(client, selection, binding), { page } = resource;
  const { epoch, actor, day } = reviewAuthority(binding), runId = page?.runId ?? selection.row.runId;
  const memory = useMemo(() => reviewMemory({ client, runId, epoch, actor, day }), [client, runId, epoch, actor, day]);
  const snapshot = useCallback(() => memory.version, [memory]);
  useSyncExternalStore(memory.subscribe, snapshot, snapshot);
  const runRevision = servedRunRevision(page, selection, binding?.authority.dayState.day);
  const facts = reviewFacts(client, memory, resource, { binding, runRevision });
  const { fresh, dirty, blocked } = facts, loadedPage = resource.state === "loaded" ? page : undefined;
  useEffect(() => {
    memory.binding = binding;
    if (loadedPage?.ocr !== undefined && loadedPage.runId === memory.runId && (memory.page?.ocr?.revision.revision ?? -1) <= loadedPage.ocr.revision.revision) memory.page = loadedPage;
    resumeReviewSave(client, memory);
  }, [client, memory, binding, loadedPage, runRevision, fresh]);
  const approve = () => {
    const request = !fresh || dirty || blocked || binding === undefined || page === undefined ? undefined : approvalRequest(binding, page);
    if (request !== undefined) void sendReviewCommand({ client, memory, request });
  };
  const uncertain = memory.attempt?.state === "uncertain" ? memory.attempt : undefined, recheck = uncertain?.request;
  const scheduleSave = () => scheduleReviewSave(client, memory);
  return { ...resource, ...reviewControls(memory, page, facts, scheduleSave), ...reviewActions(memory, page, facts, scheduleSave),
    approve, flush: () => flushReviewSave(client, memory),
    check: binding?.scope.readOnlyReason !== undefined || recheck === undefined ? undefined : () => {
      void sendReviewCommand({ client, memory, request: recheck, captured: uncertain?.captured, check: true });
    } };
}
