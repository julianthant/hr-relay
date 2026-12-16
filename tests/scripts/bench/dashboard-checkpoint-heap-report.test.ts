import { expect, it } from "vitest";
import { heapAttemptList, heapAttribution, HeapProfileSchema, heapSites, readHeapAttempt } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { heapProfileWithMissingNodeSample, heapProfileWithUnsampledNode } from "../../support/fixtures/bench/v8-heap-sampling-profile.js";

const checkout = "/checkout";
const MiB = 1024 * 1024;
const frame = (functionName: string, url = "") => ({ functionName, url, lineNumber: 9, columnNumber: 4 });
const heapProfile = { head: { id: 0, callFrame: frame("(root)"), selfSize: 0, children: [
  { id: 1, callFrame: frame("load", "file:///checkout/src/backend/store.ts"), selfSize: MiB, children: [
    { id: 2, callFrame: frame("parse", "file:///checkout/node_modules/zod/index.js"), selfSize: 6 * MiB, children: [
      { id: 3, callFrame: frame("load", "file:///checkout/src/backend/store.ts"), selfSize: 2 * MiB, children: [] },
    ] },
  ] },
  { id: 4, callFrame: frame("compile", "node:internal/vm"), selfSize: 3 * MiB, children: [] },
] }, samples: [1, 6, 2, 3].map((size, index) => ({ size: size * MiB, ordinal: index, nodeId: index + 1 })) };

it("credits live heap bytes once to each own function on the allocation stack and to the allocating function", () => {
  expect(heapSites(heapProfile, checkout)).toEqual({
    totalBytes: 12 * MiB,
    inclusive: ["- 9.0 MiB `load (src/backend/store.ts:10:5)`"],
    self: ["- 6.0 MiB `parse (node_modules/zod/index.js:10:5)`", "- 3.0 MiB `load (src/backend/store.ts:10:5)`", "- 3.0 MiB `compile (node:internal/vm:10:5)`"],
  });
  expect(() => heapSites({ head: { callFrame: frame("(root)") } }, checkout)).toThrow();
});

it("titles each heap profile with its moment, thread and sampled size", () => {
  const text = heapAttribution([{ moment: "ready", thread: "main", profile: heapProfile }], checkout);
  expect(text.split("\n").slice(0, 3)).toEqual([
    "**Live heap at ready, main: 12.0 MiB sampled**", "Own code, inclusive:", "- 9.0 MiB `load (src/backend/store.ts:10:5)`",
  ]);
});

it("accepts a V8 heap profile whose node keeps its size after its samples were collected", () => {
  expect(heapSites(heapProfileWithUnsampledNode, checkout).totalBytes).toBe(820_760);
});

it("refuses a V8 heap profile whose sample names a node missing from the tree and leaves it to the re-read", () => {
  expect(() => HeapProfileSchema.parse(heapProfileWithMissingNodeSample)).toThrow("invalid heap sample 32894");
  expect(readHeapAttempt(heapProfileWithMissingNodeSample).onlyMissingNodes).toBe(true);
});

it("places a missing-node sample against the highest ordinal and tree node ID", () => {
  expect(readHeapAttempt(heapProfileWithMissingNodeSample).evidence).toEqual({
    samples: 7, missingNodes: 1, maxOrdinal: 32894, maxTreeNodeId: 125068, earliestMissing: { ordinal: 32894, nodeId: 13 },
  });
});

it("numbers each attempt, including one without missing nodes and one that is malformed", () => {
  const attempts = [heapProfileWithMissingNodeSample, heapProfileWithUnsampledNode, {}].map(profile => readHeapAttempt(profile).evidence);
  expect(heapAttemptList(attempts)).toBe([
    "attempt 1: samples=7 missing-node=1 missing-ordinal=32894 max-ordinal=32894 missing-node-id=13 max-tree-node-id=125068",
    "attempt 2: samples=6 missing-node=0",
    "attempt 3: malformed",
  ].join("; "));
});

it.each([
  ["duplicate node", { ...heapProfile, head: { ...heapProfile.head, children: [...heapProfile.head.children, { ...heapProfile.head.children[1] }] } }, "duplicate heap node 4"],
  ["duplicate ordinal", { ...heapProfile, samples: [...heapProfile.samples, heapProfile.samples[0]] }, "invalid heap sample 0"],
  ["empty sample list", { ...heapProfile, samples: [] }, "samples"],
  ["negative sample node", { ...heapProfileWithUnsampledNode, samples: [{ ...heapProfileWithUnsampledNode.samples[0], nodeId: -1 }] }, "nodeId"],
] as const)("refuses a structurally broken heap profile with a %s", (_reason, profile, error) => {
  expect(() => HeapProfileSchema.parse(profile)).toThrow(error);
});
