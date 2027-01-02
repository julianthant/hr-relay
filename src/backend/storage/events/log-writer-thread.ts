import { parentPort, workerData } from "node:worker_threads";
import { openLogDatabases } from "../sqlite/profile-local-databases.js";
import { LogWriterRequestSchema, LogWriterStartSchema, type LogAppendResult, type LogWriterRequest } from "./log-mutations.js";
import { createLogWriterBatch } from "./log-writer-batch.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";

function reconcile(port: NonNullable<typeof parentPort>, databases: ReturnType<typeof openLogDatabases>, startup: boolean) {
  try {
    port.postMessage({ kind: "reconciling" });
    databases.reconcile(startup ? "startup" : true);
  }
  catch (error) { databases.close(); throw error; }
}

function urgentMutation(mutation: Extract<LogWriterRequest, { kind: "append" }>["mutation"]) {
  const payload = mutation.kind === "append" ? mutation.record.payload : undefined;
  return (mutation.kind !== "append")
    || (payload?.kind === "span" && payload.event.t === "span.ended" && payload.event.kind === "task");
}

function run(port: NonNullable<typeof parentPort>) {
  const { statePath, root, maxWaitMs, through, startup } = LogWriterStartSchema.parse(workerData);
  const databases = openLogDatabases(statePath, root, "live");
  let last = through;
  reconcile(port, databases, startup);
  const rows: { sequence: number; eventId: string; result: LogAppendResult }[] = [];
  let notes: TimelineEventRecord[] = [];
  const acknowledge = (through: number) => {
    port.postMessage({ kind: "committed", through, rows, notes });
    rows.length = 0;
    notes = [];
  };
  const batch = createLogWriterBatch<Extract<LogWriterRequest, { kind: "append" }>>(maxWaitMs, entries => {
    const committed = databases.apply(entries.map(({ mutation }) => mutation));
    if (committed.pruneDeferred) port.postMessage({ kind: "prune-deferred" });
    for (const [index, { mutation, sequence }] of entries.entries()) {
      if (mutation.kind !== "append") continue;
      const result = committed.results[index];
      if (result === undefined) throw new Error("log-writer-row-outcome-missing");
      rows.push({ sequence, eventId: mutation.record.eventId, result });
    }
    notes.push(...committed.notes);
  }, acknowledge);
  port.on("message", (raw: unknown) => {
    const request = LogWriterRequestSchema.parse(raw);
    if (request.kind === "state-version") {
      port.postMessage({ kind: "state-version", id: request.id, version: databases.stateVersion() });
      return;
    }
    if (request.sequence !== last + 1) throw new Error("log-writer-sequence-gap");
    last = request.sequence;
    if (request.kind === "append") {
      const { mutation } = request;
      if (mutation.kind !== "append") batch.drain();
      const urgent = urgentMutation(mutation);
      batch.append(last, request, urgent);
      return;
    }
    if (request.kind === "flush") { batch.flush(last); return; }
    batch.drain();
    if (request.kind === "reconcile") { databases.reconcile(); notes = []; }
    else databases.close();
    acknowledge(last);
    if (request.kind === "close") port.close();
  });
  port.postMessage({ kind: "ready" });
}

if (parentPort !== null) run(parentPort);
