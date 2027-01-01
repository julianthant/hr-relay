import { randomUUID } from "node:crypto";
import type { AssistantHistoryOperation } from "../../models/dashboard/assistant.js";
import { ASSISTANT_CHANGED_CHATS_MAX, type AssistantChanges } from "../../models/dashboard/subscription.js";
import type { AssistantChainRepository } from "../storage/sqlite/assistant-chains.js";
import type { AssistantM1HistoryRepository } from "../storage/sqlite/assistant-history.js";

const CHANGE_GROUP_MS = 50;
type Schedule = (delayMs: number, task: () => void) => void;
type Changed = (conversationId: string) => void;

function defaultSchedule(delayMs: number, task: () => void): void {
  setTimeout(task, delayMs).unref();
}

export function createAssistantChangeFeed(schedule: Schedule = defaultSchedule) {
  const serverId = randomUUID();
  const chats = new Map<string, number>();
  const listeners = new Set<() => void>();
  let change = 0;
  let waiting = false;
  const announce = () => {
    waiting = false;
    for (const listener of [...listeners]) listener();
  };
  return Object.freeze({
    changed(conversationId: string): void {
      change += 1;
      chats.delete(conversationId);
      chats.set(conversationId, change);
      const [oldest] = chats.keys();
      if (chats.size > ASSISTANT_CHANGED_CHATS_MAX && oldest !== undefined) chats.delete(oldest);
      if (waiting) return;
      waiting = true;
      schedule(CHANGE_GROUP_MS, announce);
    },
    read: (): AssistantChanges => ({ serverId, change, chats: [...chats].map(([id, at]) => ({ id, change: at })) }),
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
}

export function reportHistoryChanges(history: AssistantM1HistoryRepository, changed: Changed): AssistantM1HistoryRepository {
  const report = <T>(conversationId: string, result: T): T => {
    changed(conversationId);
    return result;
  };
  return Object.freeze({
    ...history,
    apply(operation: AssistantHistoryOperation, now: string) {
      const result = history.apply(operation, now);
      if (operation.operation !== "draft" && result.state !== "refused") changed(result.conversationId);
      return result;
    },
    changeQueue(...args: Parameters<AssistantM1HistoryRepository["changeQueue"]>) {
      const [operation] = args;
      return report(operation.operation === "enqueue" ? operation.request.conversationId : operation.conversationId, history.changeQueue(...args));
    },
    accept: (input: Parameters<AssistantM1HistoryRepository["accept"]>[0]) => report(input.conversationId, history.accept(input)),
    settle: (...args: Parameters<AssistantM1HistoryRepository["settle"]>) => report(args[0].acceptedTurn.conversationId, history.settle(...args)),
    appendRunWatch(...args: Parameters<AssistantM1HistoryRepository["appendRunWatch"]>) {
      const result = history.appendRunWatch(...args);
      if (result.state === "appended") changed(args[0].conversationId);
      return result;
    },
  });
}

export function reportChainChanges(store: AssistantChainRepository, changed: Changed): AssistantChainRepository {
  return Object.freeze({
    ...store,
    create(input: Parameters<AssistantChainRepository["create"]>[0]) {
      const chain = store.create(input);
      changed(chain.conversationId);
      return chain;
    },
    recordProgress(input: Parameters<AssistantChainRepository["recordProgress"]>[0]) {
      const chain = store.recordProgress(input);
      changed(chain.conversationId);
      return chain;
    },
  });
}
