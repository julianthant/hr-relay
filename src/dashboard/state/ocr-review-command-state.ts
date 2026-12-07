import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { DashboardDayState, QueueRowSignal } from "./use-dashboard-day.js";
import type { ReviewPage } from "../../models/dashboard/run-detail.js";
import type { CommandRequest } from "../../rules/commands/commands.js";
import { createRowWait } from "./row-wait.js";

export type ReviewDraft = { revision: number; fields: Record<string, Record<string, string>>; includes: Record<string, boolean> };
export type ReviewCapture = Pick<ReviewDraft, "fields" | "includes">;
type ReviewAttempt = { actedOn?: number; request?: CommandRequest; captured?: ReviewCapture;
  state: "pending" | "uncertain" | "conflict" | "refused"; text: string };
type RowWatch = { readonly dayState: DashboardDayState; readonly resume: () => void; readonly stop: () => void;
  owed?: { readonly revision: number; due: boolean; readonly stop: () => void } };
export interface ReviewMemory {
  readonly runId: string;
  readonly scope: string;
  draft?: ReviewDraft; attempt?: ReviewAttempt;
  confirmed?: { revision: number; approved: boolean }; discardedRecords?: readonly string[];
  binding?: DashboardCommandBinding; page?: ReviewPage;
  watch?: RowWatch; saveTimer?: ReturnType<typeof setTimeout>;
  version: number; listeners: Set<() => void>;
  readonly subscribe: (notify: () => void) => () => void;
  readonly prune: () => void;
}
type ReviewOwner = { client: DashboardClient; runId: string; epoch?: object; actor?: string; day?: string };
type ReviewScope = Omit<ReviewOwner, "runId">;

export const hasReviewDraft = (draft: ReviewDraft | undefined): draft is ReviewDraft => draft !== undefined && (Object.keys(draft.fields).length > 0 || Object.keys(draft.includes).length > 0);

const reviewMemories = new WeakMap<DashboardClient, WeakMap<object, Map<string, ReviewMemory>>>();

function retained(memory: ReviewMemory): boolean {
  return memory.listeners.size > 0 || memory.watch !== undefined || memory.saveTimer !== undefined || hasReviewDraft(memory.draft)
    || memory.attempt?.state === "pending" || memory.attempt?.state === "uncertain";
}

function ownerMemories({ client, epoch }: ReviewScope): Map<string, ReviewMemory> {
  let clients = reviewMemories.get(client);
  if (clients === undefined) { clients = new WeakMap(); reviewMemories.set(client, clients); }
  let memories = clients.get(epoch ?? client);
  if (memories === undefined) { memories = new Map(); clients.set(epoch ?? client, memories); }
  return memories;
}

export function reviewMemory(owner: ReviewOwner): ReviewMemory {
  const memories = ownerMemories(owner), key = JSON.stringify([owner.actor, owner.day, owner.runId]), held = memories.get(key);
  if (held !== undefined) return held;
  const memory: ReviewMemory = {
    runId: owner.runId, scope: JSON.stringify([owner.actor, owner.day]), version: 0, listeners: new Set(),
    subscribe: notify => {
      memories.set(key, memory);
      memory.listeners.add(notify);
      return () => {
        memory.listeners.delete(notify);
        // StrictMode can unsubscribe and resubscribe within the same commit.
        queueMicrotask(memory.prune);
      };
    },
    prune: () => { if (!retained(memory) && memories.get(key) === memory) memories.delete(key); },
  };
  return memory;
}

export function publishReview(memory: ReviewMemory): void {
  memory.version++;
  for (const notify of memory.listeners) notify();
  memory.prune();
}

function releaseIdleWatch(memory: ReviewMemory): void {
  const watch = memory.watch;
  if (watch === undefined || watch.owed !== undefined || hasReviewDraft(memory.draft)) return;
  watch.stop();
  memory.watch = undefined;
  memory.prune();
}

function settleOwed(watch: RowWatch): void {
  watch.owed?.stop();
  watch.owed = undefined;
}

function payOwed(memory: ReviewMemory, watch: RowWatch): void {
  const owed = watch.owed, served = watch.dayState.queueRowRevision(memory.runId);
  if (owed === undefined || served === undefined || served <= owed.revision && !owed.due) return;
  settleOwed(watch);
  if (served <= owed.revision) watch.dayState.refresh();
}

function detachWatch(memory: ReviewMemory, watch: RowWatch): void {
  settleOwed(watch);
  watch.stop();
  if (memory.watch === watch) memory.watch = undefined;
  memory.prune();
}

function observeRow(memory: ReviewMemory, watch: RowWatch, signal: QueueRowSignal): void {
  if (signal === "retired") { detachWatch(memory, watch); return; }
  payOwed(memory, watch);
  watch.resume();
  releaseIdleWatch(memory);
}

export function watchReviewRow(memory: ReviewMemory, dayState: DashboardDayState, resume: () => void): void {
  if (memory.watch?.dayState.subscribeQueueRows === dayState.subscribeQueueRows) return;
  memory.watch?.stop();
  memory.watch?.owed?.stop();
  const stops: (() => void)[] = [];
  const watch: RowWatch = { dayState, resume, stop: () => { for (const stop of stops) stop(); } };
  memory.watch = watch;
  stops.push(dayState.subscribeQueueRows(signal => observeRow(memory, watch, signal)));
}

export function bindReviewOwner(owner: ReviewScope, binding: DashboardCommandBinding, resume: (memory: ReviewMemory) => void): void {
  const scope = JSON.stringify([owner.actor, owner.day]);
  for (const sibling of ownerMemories(owner).values()) {
    if (sibling.scope !== scope) continue;
    sibling.binding = binding;
    if (!hasReviewDraft(sibling.draft)) continue;
    watchReviewRow(sibling, binding.authority.dayState, () => resume(sibling));
    resume(sibling);
  }
}

export function oweRowRefresh(memory: ReviewMemory, revision: number): void {
  const watch = memory.watch;
  if (watch === undefined) return;
  settleOwed(watch);
  const served = watch.dayState.queueRowRevision(memory.runId);
  if (served !== undefined && served > revision) { releaseIdleWatch(memory); return; }
  const wait = createRowWait();
  const owed = { revision, due: false, stop: wait.stop };
  watch.owed = owed;
  wait.wait(revision, revision, () => {
    if (watch.owed !== owed) return;
    owed.due = true;
    payOwed(memory, watch);
    releaseIdleWatch(memory);
  });
}
