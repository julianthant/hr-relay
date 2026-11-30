import { randomUUID } from "node:crypto";
import { AssistantRunWatchEventSchema, type AssistantReplyPart, type AssistantRunWatchEvent } from "../../models/dashboard/assistant.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../models/run/record.js";
import type { Clock } from "../../rules/time/clock.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

export type RunWatchScope = Readonly<{ kind: "run" | "batch"; id: string }>;
export type RunWatchCandidate = Readonly<{ conversationId: string; runId: string; since: string; needsRecorded: boolean }>;
export interface RunWatchStore {
  change(input: Readonly<{ conversationId: string; scope: RunWatchScope; at: string; runIds: readonly string[]; action: "add" | "remove" }>): void;
  candidates(now: string): readonly RunWatchCandidate[];
  firstPark(candidate: RunWatchCandidate): string | undefined;
  observe(event: AssistantRunWatchEvent): void;
  pending(now: string): readonly AssistantRunWatchEvent[];
  delivered(id: string): void;
  view(now: string): Readonly<{ events: readonly AssistantRunWatchEvent[]; needsYou: number }>;
}

interface WatcherOptions {
  store: RunWatchStore;
  clock: Clock;
  atomic<T>(work: () => T): T;
  assertCurrent(): void;
  run(runId: string): RunRecord | undefined;
  batch(batchId: string): readonly RunRecord[];
  label(workflowId: string): string;
  append(event: AssistantRunWatchEvent, part: AssistantReplyPart, now: string): Readonly<{ state: "appended" | "deferred" }>;
}

export const assistantRunWatchPart = (event: AssistantRunWatchEvent): AssistantReplyPart => ({
  kind: "text", runs: [{ kind: "plain", text: `${event.title}. ` }, { kind: "link", label: "View run", target: event.target }],
});

export function createAssistantRunWatcher(options: WatcherOptions) {
  const { store } = options;
  const now = () => options.clock.now().toISOString();
  function observe(candidate: RunWatchCandidate, run: RunRecord, state: AssistantRunWatchEvent["state"], at: string, status: string) {
    const workflow = options.label(run.envelope.workflow), number = run.runNumber === undefined ? "" : ` #${String(run.runNumber)}`;
    store.observe(AssistantRunWatchEventSchema.parse({ id: randomUUID(), conversationId: candidate.conversationId, state, at,
      title: `${workflow}${number} ${status}`,
      target: { kind: "run", runId: run.envelope.runId, day: searchPartitionDay(new Date(run.envelope.enqueuedAt)), section: "logs" } }));
  }
  return Object.freeze({
    change(conversationId: string, runId: string, kind: RunWatchScope["kind"], action: "add" | "remove"): AssistantReplyPart {
      options.assertCurrent();
      const run = options.run(runId), scopeId = kind === "batch" ? run?.sessionId : runId;
      if (scopeId === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
      const runs = action === "remove" ? [] : kind === "batch" ? options.batch(scopeId) : run === undefined ? [] : [run];
      const runIds = runs.filter(row => row.lifecycle.state !== "terminal").map(row => row.envelope.runId);
      if (action === "add" && runIds.length === 0) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
      store.change({ conversationId, scope: { kind, id: scopeId }, action, at: now(), runIds });
      return { kind: "text", runs: [{ kind: "plain", text: action === "add" ? `Watching this ${kind}.` : `Removed the requested watch for this ${kind}.` }] };
    },
    reconcile(): void {
      options.assertCurrent();
      const at = now();
      for (const candidate of store.candidates(at)) {
        const run = options.run(candidate.runId);
        if (run === undefined) continue;
        const { lifecycle } = run;
        if (!candidate.needsRecorded) {
          const parked = lifecycle.state === "parked-gate" || lifecycle.state === "parked-write" ? lifecycle.parkedAt : store.firstPark(candidate);
          if (parked !== undefined) observe(candidate, run, "needs-you", parked, "needs you");
        }
        if (lifecycle.state === "terminal") {
          const outcome = lifecycle.outcome;
          observe(candidate, run, outcome === "failed" ? "failed" : "finished", lifecycle.endedAt,
            outcome === "done" ? "finished" : outcome === "failed" ? "failed" : `ended (${outcome})`);
        }
      }
      for (const event of store.pending(at)) options.atomic(() => {
        if (options.append(event, assistantRunWatchPart(event), at).state === "appended") store.delivered(event.id);
      });
    },
    view() { options.assertCurrent(); return store.view(now()); },
  });
}
