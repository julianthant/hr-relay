import { randomUUID } from "node:crypto";
import { AssistantRunWatchEventSchema, assistantRunWatchPart, type AssistantReplyPart, type AssistantRunWatchEvent } from "../../models/dashboard/assistant.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../models/run/record.js";
import type { Clock } from "../../rules/time/clock.js";
import type { RunWatchCandidate, RunWatchIdentity, RunWatchScope, RunWatchStore } from "../storage/sqlite/assistant-run-watches.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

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

export function createAssistantRunWatcher(options: WatcherOptions) {
  const { store } = options;
  const now = () => options.clock.now().toISOString();
  const identity = (run: RunRecord): RunWatchIdentity => ({ runId: run.envelope.runId, workflow: run.envelope.workflow,
    runNumber: run.runNumber ?? null, enqueuedAt: run.envelope.enqueuedAt });
  const parkedAt = ({ lifecycle }: RunRecord) => lifecycle.state === "parked-gate" || lifecycle.state === "parked-write" ? lifecycle.parkedAt : undefined;
  function event(conversationId: string, run: RunWatchIdentity, state: AssistantRunWatchEvent["state"], at: string, status: string) {
    const workflow = options.label(run.workflow), number = run.runNumber === null ? "" : ` #${String(run.runNumber)}`;
    return AssistantRunWatchEventSchema.parse({ id: randomUUID(), conversationId, state, at,
      title: `${workflow}${number} ${status}`,
      target: { kind: "run", runId: run.runId, day: searchPartitionDay(new Date(run.enqueuedAt)), section: "logs" } });
  }
  function record(candidate: RunWatchCandidate, run: RunRecord | undefined) {
    const deleted = run === undefined ? store.deletedTerminal(candidate) : undefined;
    const target = run === undefined ? deleted : identity(run);
    if (target === undefined) return;
    const terminal = deleted ?? store.firstTerminal(candidate) ?? (run?.lifecycle.state === "terminal" ? run.lifecycle : undefined);
    if (!candidate.needsRecorded) {
      const parked = (run !== undefined && terminal === undefined ? parkedAt(run) : undefined) ?? store.firstPark(candidate, terminal?.endedAt);
      if (parked !== undefined) store.observe(event(candidate.conversationId, target, "needs-you", parked, "needs you"), candidate.cycle);
    }
    if (terminal !== undefined) {
      const { outcome, endedAt } = terminal;
      store.observe(event(candidate.conversationId, target, outcome === "failed" ? "failed" : "finished", endedAt,
        outcome === "done" ? "finished" : outcome === "failed" ? "failed" : `ended (${outcome})`), candidate.cycle);
    }
  }
  return Object.freeze({
    change(conversationId: string, runId: string, kind: RunWatchScope["kind"], action: "add" | "remove", runNumber?: number): AssistantReplyPart {
      options.assertCurrent();
      options.atomic(() => {
        const run = options.run(runId), scopeId = kind === "batch" ? run?.sessionId : runId;
        if (scopeId === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
        if (runNumber !== undefined && run?.runNumber !== runNumber) throw new AssistantToolRefusal("ASSISTANT_EDIT_REFUSED");
        const scope = { kind, id: scopeId };
        const at = now();
        if (action === "remove") {
          for (const candidate of store.candidates(at, conversationId, scope)) record(candidate, options.run(candidate.runId));
          store.change({ conversationId, scope, action, at, members: [] });
          return;
        }
        const runs = kind === "batch" ? options.batch(scopeId) : run === undefined ? [] : [run];
        const active = new Map<string, RunRecord>(runs.filter(row => row.lifecycle.state !== "terminal").map(row => [row.envelope.runId, row]));
        if (active.size === 0) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
        for (const candidate of store.candidates(at, conversationId)) {
          const member = active.get(candidate.runId);
          if (member !== undefined) record(candidate, member);
        }
        const members = [...active.values()].map(row => {
          const target = identity(row), parked = parkedAt(row);
          return { runId: target.runId, enqueuedAt: target.enqueuedAt, version: row.version,
            park: parked === undefined ? null : event(conversationId, target, "needs-you", parked, "needs you") };
        });
        store.change({ conversationId, scope, action, at, members });
      });
      return { kind: "text", runs: [{ kind: "plain", text: action === "add" ? `Watching this ${kind}.` : `Removed the requested watch for this ${kind}.` }] };
    },
    reconcile(): void {
      options.assertCurrent();
      const at = now();
      for (const candidate of store.candidates(at)) record(candidate, options.run(candidate.runId));
      for (const event of store.pending(at)) options.atomic(() => {
        if (options.append(event, assistantRunWatchPart(event), at).state === "appended") store.delivered(event.id);
      });
    },
    view() { options.assertCurrent(); return store.view(now()); },
  });
}
