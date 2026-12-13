import { expect, it } from "vitest";
import { z } from "zod";
import { benchResultSchema, benchVerdict, measurement, trials } from "../../../scripts/bench/bench-result.js";
import { parseCpuProfile, parseTraceProfile } from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { HeapProfileSchema } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { createLedger, requestCapture, requireCaptures } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { outOfOrderCpuProfile as cpu, v8TraceEvents as trace } from "../../support/fixtures/bench/out-of-order-cpu-profile.js";

const ledger = createLedger();
const worker = requestCapture(ledger, "worker-1", "worker statistics");
worker.state = "measured";
worker.data = { heapUsedBytes: 3 };
const schema = benchResultSchema({
  idle: trials(3), reads: trials(3), firstRead: trials(3),
  cpu: measurement(parseCpuProfile), trace: measurement(parseTraceProfile),
  dataLossOccurred: z.literal(false), heap: HeapProfileSchema, workers: measurement(requireWorkerReads),
});
function requireWorkerReads(value: typeof ledger) {
  requireCaptures(value);
  return value;
}
const frame = cpu.nodes[0].callFrame;
const heap = { head: { id: 1, callFrame: frame, selfSize: 3, children: [] }, samples: [{ nodeId: 1, size: 3, ordinal: 1 }] };
const complete = { idle: [0, 1, 2], reads: [1, 2, 3], firstRead: [2, 3, 4], cpu, trace, dataLossOccurred: false, heap, workers: ledger };
const [start, chunk, end] = trace;
const batch = (data: unknown) => ({ ...chunk, args: { data } });
const sample = (samples: number[], timeDeltas: number[]) => batch({ cpuProfile: { samples }, timeDeltas });
const missingWorker = (state: string) => ({ ...ledger, entries: [{ ...worker, state }] });

it.each([
  ["checkpoint absent from every trial", { idle: undefined }, "idle"],
  ["duplicate checkpoint", { reads: [1, 2, 3, 4] }, "reads"],
  ["missing first read", { firstRead: [1, 2] }, "firstRead"],
  ["nonfinite sample", { reads: [1, NaN, 3] }, "reads"],
  ["empty CPU", { cpu: { ...cpu, samples: [], timeDeltas: [] } }, "samples-missing"],
  ["parentless sample", { cpu: { ...cpu, nodes: cpu.nodes.slice(1) } }, "root-invalid"],
  ["missing header", { trace: [chunk, end] }, "start-missing"],
  ["duplicate header", { trace: [start, ...trace] }, "start-duplicate"],
  ["misplaced end", { trace: [{ ...start, args: { data: { startTime: 1, endTime: 2 } } }, chunk] }, "start-invalid"],
  ["missing identity", { trace: [{ ...start, pid: undefined }, chunk] }, "identity-invalid"],
  ["missing end", { trace: [start, chunk] }, "end-missing"],
  ["duplicate end", { trace: [...trace, end] }, "end-duplicate"],
  ["late chunk", { trace: [...trace, chunk] }, "chunk-after-end"],
  ["overrun", { trace: [start, chunk, batch({ endTime: 5000001 })] }, "sample-after-end"],
  ["offsetting batches", { trace: [start, sample([1, 2], [1]), sample([1], [2, 3]), end] }, "delta-missing"],
  ["missing node", { trace: [start, sample([9], [1]), end] }, "node-missing"],
  ["cycle", { trace: [start, batch({ cpuProfile: { nodes: [{ id: 1, parent: 1, callFrame: frame }], samples: [1] }, timeDeltas: [1] }), end] }, "cycle"],
  ["empty thread", { trace: [...trace, { ...start, id: 2 }, { ...end, id: 2 }] }, "samples-missing"],
  ["lost trace data", { dataLossOccurred: true }, "dataLossOccurred"],
  ["empty heap", { heap: { ...heap, samples: [] } }, "samples"],
  ["unknown heap sample", { heap: { ...heap, samples: [{ nodeId: 2, size: 3, ordinal: 1 }] } }, "heap"],
  ["rejected worker read", { workers: missingWorker("rejected") }, "worker-1"],
  ["pending worker reply", { workers: missingWorker("pending") }, "worker-1"],
  ["stale capture", { workers: { ...ledger, runId: "other" } }, "identity-invalid"],
  ["colliding captures", { workers: { ...ledger, entries: [worker, worker] } }, "identity-invalid"],
] as const)("fails and names %s", (_name, change, reason) => {
  const result = schema.safeParse({ ...complete, ...change });
  expect(benchVerdict(result)).toEqual({ verdict: "FAIL", reason: expect.stringContaining(reason) });
});

it("accepts measured zero and complete profiles", () => {
  expect(benchVerdict(schema.safeParse(complete))).toEqual({ verdict: "PASS" });
});
