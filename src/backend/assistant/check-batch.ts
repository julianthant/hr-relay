import { ASSISTANT_START_ROWS_MAX, type AssistantAcceptedTurn, type AssistantFailureCode, type AssistantM1ConversationWire } from "../../models/dashboard/assistant.js";
import type { RunRecord } from "../../models/run/record.js";
import type { createAssistantSessionAuthorization } from "./authorization.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

export type CheckRuns<Result> = Readonly<{
  read(runId: string): RunRecord | undefined;
  result(runId: string, version: number): Result | null;
  observe(runId: string, listener: () => void): () => void;
  cancel(run: RunRecord): Promise<boolean>;
}>;
export type CheckObservation<Row, Result> = Readonly<{ row: Row; run: RunRecord;
  result: Result | Readonly<{ state: "unavailable"; code: AssistantFailureCode }> }>;
export type CheckProgress = NonNullable<AssistantM1ConversationWire["crossCheck"]>;
export type CheckTurn = Readonly<{
  accepted: AssistantAcceptedTurn;
  start: ReturnType<typeof createAssistantSessionAuthorization>["start"] | undefined;
  signal: AbortSignal;
  stopped(): boolean;
  assertOwner(): void;
  assertCurrent(): void;
  progress(read: (() => CheckProgress) | undefined): void;
}>;
export type CheckBatchInput<Row, Result> = Readonly<{
  rows: readonly Row[];
  key(row: Row): string;
  admittedKey(run: RunRecord): string | undefined;
  start(keys: readonly string[]): Promise<readonly RunRecord[]>;
  runs: CheckRuns<Result>;
  signal: AbortSignal;
  operatorStopped(): boolean;
  assertOwner(): void;
  progress(completed: number): void;
}>;
type Failed<Row> = Readonly<{ row: Row; run: RunRecord }>;
type Settled<Row, Result> = Readonly<{ observation: CheckObservation<Row, Result> }> | Readonly<{ failed: Failed<Row> }> | undefined;

async function waitForCheck(runs: Pick<CheckRuns<unknown>, "read" | "observe">, runId: string, signal: AbortSignal): Promise<RunRecord | undefined> {
  for (;;) {
    const current = runs.read(runId);
    if (current === undefined || current.lifecycle.state === "terminal" || signal.aborted) return current;
    let detach = () => {}, wake = () => {};
    try {
      await new Promise<void>(resolve => {
        wake = resolve;
        detach = runs.observe(runId, wake);
        signal.addEventListener("abort", wake, { once: true });
        if (signal.aborted || runs.read(runId)?.version !== current.version) wake();
      });
    } finally {
      detach();
      signal.removeEventListener("abort", wake);
    }
  }
}

function admittedRow<Row, Result>(input: CheckBatchInput<Row, Result>, admitted: RunRecord, members: Map<string, Row>): Row {
  const key = input.admittedKey(admitted), row = key === undefined ? undefined : members.get(key);
  if (key === undefined || row === undefined) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  members.delete(key);
  return row;
}

async function observeCheck<Row, Result>(input: CheckBatchInput<Row, Result>, admitted: RunRecord, members: Map<string, Row>,
  counts: { completed: number; stopUnconfirmed: number }): Promise<Settled<Row, Result>> {
  const { runs, signal, operatorStopped } = input;
  const row = admittedRow(input, admitted, members);
  const runId = admitted.envelope.runId;
  let current = await waitForCheck(runs, runId, signal);
  input.assertOwner();
  if (operatorStopped() && current !== undefined && current.lifecycle.state !== "terminal") {
    if (!await runs.cancel(current)) counts.stopUnconfirmed++;
    input.assertOwner();
    current = runs.read(runId);
  }
  if (current?.lifecycle.state !== "terminal" || current.lifecycle.outcome === "cancelled") return undefined;
  input.progress(++counts.completed);
  if (current.lifecycle.outcome !== "done") return { failed: { row, run: current } };
  try {
    const result: CheckObservation<Row, Result>["result"] = runs.result(runId, current.version) ?? { state: "unavailable", code: "ASSISTANT_READ_UNAVAILABLE" };
    return { observation: { row, run: current, result } };
  } catch (error) {
    if (!(error instanceof AssistantToolRefusal)) throw error;
    return { observation: { row, run: current, result: { state: "unavailable", code: error.code } } };
  }
}

export async function runCheckBatch<Row, Result>(input: CheckBatchInput<Row, Result>) {
  const { rows, signal, operatorStopped } = input, observations: CheckObservation<Row, Result>[] = [], failed: Failed<Row>[] = [];
  const limit = ASSISTANT_START_ROWS_MAX;
  const counts = { completed: 0, stopUnconfirmed: 0 };
  let startRefusal: AssistantFailureCode | undefined;
  for (let offset = 0; offset < rows.length && !signal.aborted; offset += limit) {
    const wave = rows.slice(offset, offset + limit), members = new Map(wave.map(row => [input.key(row), row]));
    let started: readonly RunRecord[];
    try { started = await input.start(wave.map(row => input.key(row))); }
    catch (error) {
      if (signal.aborted && (error === signal.reason || error instanceof DOMException && error.name === "AbortError")) break;
      if (!(error instanceof AssistantToolRefusal)) throw error;
      startRefusal = error.code;
      break;
    }
    input.assertOwner();
    const outcomes = await Promise.all(started.map(admitted => observeCheck(input, admitted, members, counts)));
    for (const outcome of outcomes) {
      if (outcome !== undefined && "failed" in outcome) failed.push(outcome.failed);
      else if (outcome !== undefined) observations.push(outcome.observation);
    }
    if (members.size > 0) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  }
  return { observations, failed, stopped: operatorStopped(), startRefusal, stopUnconfirmed: counts.stopUnconfirmed };
}
