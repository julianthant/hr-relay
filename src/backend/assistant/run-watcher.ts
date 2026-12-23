import { AssistantRunWatchEventSchema, assistantRunWatchPart, type AssistantReplyPart, type AssistantRunWatchEvent } from "../../models/dashboard/assistant.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../models/run/record.js";
import type { Clock } from "../../rules/time/clock.js";
import type { RunWatchScope, RunWatchStore } from "../storage/sqlite/assistant-run-watches.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

interface WatcherOptions {
  store: RunWatchStore;
  clock: Clock;
  atomic<T>(work: () => T): T;
  assertCurrent(): void;
  run(runId: string): RunRecord | undefined;
  batch(batchId: string): readonly RunRecord[];
  label(workflowId: string): string;
  changed?(conversationId: string): void;
  append(event: AssistantRunWatchEvent, part: AssistantReplyPart, now: string): Readonly<{ state: "appended" | "deferred" }>;
}

function linkedRunStates(store: RunWatchStore, now: string): ReadonlyMap<string, string> {
  const states = new Map<string, string>();
  for (const { conversationId, runId, state, watching } of store.runStates(now)) {
    states.set(conversationId, `${states.get(conversationId) ?? ""}${runId}:${state}:${String(watching)};`);
  }
  return states;
}

function createRunStateReport({ store, changed }: Pick<WatcherOptions, "store" | "changed">) {
  let reported: ReadonlyMap<string, string> | undefined;
  return (at: string): void => {
    const prior = reported;
    const current = linkedRunStates(store, at);
    reported = current;
    if (prior === undefined) return;
    for (const id of new Set([...prior.keys(), ...current.keys()])) if (prior.get(id) !== current.get(id)) changed?.(id);
  };
}

export function createAssistantRunWatcher(options: WatcherOptions) {
  const { store } = options;
  const reportRunStates = createRunStateReport(options);
  const now = () => options.clock.now().toISOString();
  return Object.freeze({
    change(conversationId: string, runId: string, request: Readonly<{ kind: RunWatchScope["kind"];
      action: "add" | "remove"; selected?: string | undefined; number?: number | undefined }>): AssistantReplyPart {
      const { kind, action } = request;
      options.assertCurrent();
      options.atomic(() => {
        const requestedId = request.selected ?? (request.number === undefined ? undefined : store.runIdByNumber(request.number));
        const run = options.run(runId), scopeId = kind === "batch" ? run?.sessionId : runId;
        if (run === undefined || runId !== requestedId || scopeId === undefined
          || (request.number !== undefined && request.number !== run.runNumber)) throw new AssistantToolRefusal("ASSISTANT_WATCH_TARGET_REQUIRED");
        const scope = { kind, id: scopeId };
        const runs = action === "remove" ? [] : kind === "batch" ? options.batch(scopeId) : [run];
        const members = runs.filter(row => row.lifecycle.state !== "terminal").map(({ envelope, lifecycle, runNumber, version }) => ({
          runId: envelope.runId, version,
          park: lifecycle.state === "parked-gate" || lifecycle.state === "parked-write" ? {
            at: lifecycle.parkedAt, workflow: envelope.workflow, runNumber: runNumber ?? null, enqueuedAt: envelope.enqueuedAt, outcome: "parked" as const,
          } : null,
        }));
        if (action === "add" && members.length === 0) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
        store.change({ conversationId, scope, action, at: now(), members });
      });
      return { kind: "text", runs: [{ kind: "plain", text: action === "add" ? `Watching this ${kind}.` : `Removed the requested watch for this ${kind}.` }] };
    },
    reconcile(): void {
      options.assertCurrent();
      const at = now();
      reportRunStates(at);
      for (const observed of store.pending(at)) options.atomic(() => {
        const { id, conversationId, runId, runNumber, workflow, enqueuedAt, outcome, state } = observed;
        const number = runNumber === null ? "" : ` #${String(runNumber)}`;
        const status = outcome === "parked" ? "needs you" : outcome === "done" ? "finished" : outcome === "failed" ? "failed" : `ended (${outcome})`;
        const event = AssistantRunWatchEventSchema.parse({ id, conversationId, state, at: observed.at,
          title: `${options.label(workflow)}${number} ${status}`,
          target: { kind: "run", runId, day: searchPartitionDay(new Date(enqueuedAt)), section: "logs" } });
        if (options.append(event, assistantRunWatchPart(event), at).state === "appended") store.delivered(event);
      });
    },
    view() { options.assertCurrent(); return store.view(now()); },
  });
}
