import { expect, it } from "vitest";
import { z } from "zod";
import { benchResultSchema, benchVerdict, measurement, trials } from "../../../scripts/bench/bench-result.js";
import { parseCpuProfile } from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { HeapProfileSchema } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { createLedger, requestCapture, requireCaptures } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { outOfOrderCpuProfile as cpu } from "../../support/fixtures/bench/out-of-order-cpu-profile.js";

const ledger = createLedger();
const worker = requestCapture(ledger, "worker-1", "worker statistics");
worker.state = "measured";
worker.data = { heapUsedBytes: 3 };
const schema = benchResultSchema({
  idle: trials(3), reads: trials(3), firstRead: trials(3), dayStream: trials(3),
  cpu: measurement(parseCpuProfile),
  dataLossOccurred: z.literal(false), heap: HeapProfileSchema, workers: measurement(requireWorkerReads),
});
function requireWorkerReads(value: typeof ledger) {
  requireCaptures(value);
  return value;
}
const frame = cpu.nodes[0].callFrame;
const heap = { head: { id: 1, callFrame: frame, selfSize: 3, children: [] }, samples: [{ nodeId: 1, size: 3, ordinal: 1 }] };
const complete = { idle: [0, 1, 2], reads: [1, 2, 3], firstRead: [2, 3, 4], dayStream: [3, 4, 5], cpu, dataLossOccurred: false, heap, workers: ledger };
const missingWorker = (state: string) => ({ ...ledger, entries: [{ ...worker, state }] });

it.each([
  ["checkpoint absent from every trial", { idle: undefined }, "idle"],
  ["duplicate checkpoint", { reads: [1, 2, 3, 4] }, "reads"],
  ["missing first read", { firstRead: [1, 2] }, "firstRead"],
  ["nonfinite sample", { reads: [1, NaN, 3] }, "reads"],
  ["missing day stream", { dayStream: undefined }, "dayStream"],
  ["dropped stream sample", { dayStream: [1, 2] }, "dayStream"],
  ["missing CPU end", { cpu: { ...cpu, endTime: undefined } }, "endTime"],
  ["missing CPU delta", { cpu: { ...cpu, timeDeltas: [1] } }, "timeDeltas"],
  ["fractional CPU delta", { cpu: { ...cpu, timeDeltas: [1, 2, 3, 4.5] } }, "timeDeltas"],
  ["duplicate CPU node", { cpu: { ...cpu, nodes: [...cpu.nodes, cpu.nodes[1]] } }, "node-duplicate"],
  ["empty CPU", { cpu: { ...cpu, samples: [], timeDeltas: [] } }, "samples-missing"],
  ["parentless sample", { cpu: { ...cpu, nodes: cpu.nodes.slice(1) } }, "root-invalid"],
  ["missing node", { cpu: { ...cpu, samples: [9, 9, 9, 9] } }, "node-missing"],
  ["cycle", { cpu: { ...cpu, nodes: [{ id: 2, callFrame: frame, children: [3] }, { id: 3, callFrame: frame, children: [2] }] } }, "cycle"],
  ["lost capture data", { dataLossOccurred: true }, "dataLossOccurred"],
  ["empty heap", { heap: { ...heap, samples: [] } }, "samples"],
  ["unknown heap sample", { heap: { ...heap, samples: [{ nodeId: 2, size: 3, ordinal: 1 }] } }, "heap"],
  ["duplicate heap ordinal", { heap: { ...heap, samples: [...heap.samples, ...heap.samples] } }, "invalid heap sample"],
  ["duplicate heap node", { heap: { ...heap, head: { ...heap.head, children: [{ ...heap.head }] } } }, "duplicate heap node 1"],
  ["missing worker data", { workers: { ...ledger, entries: [{ ...worker, data: undefined }] } }, "data missing"],
  ["pending heap packet", { workers: { ...ledger, entries: [{ ...worker, kind: "heap read", state: "pending" }] } }, "pending"],
  ["rejected worker read", { workers: missingWorker("rejected") }, "worker-1"],
  ["pending worker reply", { workers: missingWorker("pending") }, "worker-1"],
  ["stale capture", { workers: { ...ledger, runId: "other" } }, "identity-invalid"],
  ["colliding captures", { workers: { ...ledger, entries: [worker, worker] } }, "identity-invalid"],
] as const)("fails and names %s", (_name, change, reason) => {
  const result = schema.safeParse({ ...complete, ...change });
  const verdict = benchVerdict(result);
  expect(verdict.verdict).toBe("FAIL");
  expect(verdict.reason).toContain(reason);
});

it("accepts measured zero and complete profiles", () => {
  expect(benchVerdict(schema.safeParse(complete))).toEqual({ verdict: "PASS" });
});
