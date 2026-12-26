import type { LogAppendReceipt, LogAppendResult, LogWriterRequest } from "./log-mutations.js";

export type Pending = {
  request: Exclude<LogWriterRequest, { kind: "state-version" }>;
  settle?(result?: LogAppendResult): void;
  reject?(error: Error): void;
};

export function matchReceipts(pending: Map<number, Pending>, through: number, rows: readonly LogAppendReceipt[]) {
  const committed: [number, Pending][] = [];
  const results = new Map(rows.map(row => [row.sequence, row]));
  let appends = 0;
  for (const entry of pending) {
    const [sequence, { request }] = entry;
    if (sequence > through) break;
    committed.push(entry);
    if (request.kind !== "append" || request.mutation.kind !== "append") continue;
    appends++;
    if (results.get(sequence)?.eventId !== request.mutation.record.eventId) throw new Error("log-writer-row-acknowledgment-invalid");
  }
  if (results.size !== rows.length || results.size !== appends) throw new Error("log-writer-row-acknowledgment-invalid");
  return { committed, results };
}
