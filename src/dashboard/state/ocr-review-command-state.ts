import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { ReviewPage } from "../../models/dashboard/run-detail.js";
import type { CommandRequest } from "../../rules/commands/commands.js";
import { createRowWait } from "./run-wiring-adapter.js";

export type ReviewDraft = { revision: number; fields: Record<string, Record<string, string>>; includes: Record<string, boolean> };
export type ReviewCapture = Pick<ReviewDraft, "fields" | "includes">;
export type ReviewAttempt = { actedOn?: number; request?: CommandRequest; captured?: ReviewCapture;
  state: "pending" | "uncertain" | "conflict" | "refused"; text: string };
type OwedRefresh = { readonly stop: () => void };
export interface ReviewMemory {
  readonly runId: string;
  draft?: ReviewDraft; attempt?: ReviewAttempt;
  confirmed?: { revision: number; approved: boolean }; discardedRecords?: readonly string[];
  binding?: DashboardCommandBinding; page?: ReviewPage; heldRevision?: number;
  owed?: OwedRefresh; saveTimer?: ReturnType<typeof setTimeout>;
  version: number; listeners: Set<() => void>;
  readonly subscribe: (notify: () => void) => () => void;
  readonly prune: () => void;
}
type ReviewOwner = { client: DashboardClient; runId: string; epoch?: object; actor?: string; day?: string };

export const hasReviewDraft = (draft: ReviewDraft | undefined): draft is ReviewDraft => draft !== undefined && (Object.keys(draft.fields).length > 0 || Object.keys(draft.includes).length > 0);

const reviewMemories = new WeakMap<DashboardClient, WeakMap<object, Map<string, ReviewMemory>>>();

function retained(memory: ReviewMemory): boolean {
  return memory.listeners.size > 0 || memory.owed !== undefined || memory.saveTimer !== undefined || hasReviewDraft(memory.draft)
    || memory.attempt?.state === "pending" || memory.attempt?.state === "uncertain";
}

function ownerMemories({ client, epoch }: ReviewOwner): Map<string, ReviewMemory> {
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
    runId: owner.runId, version: 0, listeners: new Set(),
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

function settleOwed(memory: ReviewMemory, owed: OwedRefresh): void {
  owed.stop();
  if (memory.owed !== owed) return;
  memory.owed = undefined;
  memory.prune();
}

export function oweRowRefresh(memory: ReviewMemory, revision: number, confirming: DashboardCommandBinding): void {
  if (memory.owed !== undefined) settleOwed(memory, memory.owed);
  const dayState = confirming.authority.dayState;
  const advanced = (): boolean => { const served = dayState.queueRowRevision(memory.runId); return served !== undefined && served > revision; };
  if (advanced()) return;
  const wait = createRowWait(), stops = [wait.stop];
  const owed: OwedRefresh = { stop: () => { for (const stop of stops) stop(); } };
  stops.push(dayState.subscribeQueueRows(() => { if (advanced()) settleOwed(memory, owed); }));
  wait.wait(revision, revision, () => {
    if (!advanced() && memory.binding?.scope === confirming.scope) memory.binding.authority.dayState.refresh();
    settleOwed(memory, owed);
  });
  memory.owed = owed;
}
