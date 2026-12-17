import { z } from "zod";
import type { HeapBreakdown } from "./dashboard-checkpoint-heap.js";
import { outsideHeaps } from "./dashboard-checkpoint-measures.js";
import { CallFrameSchema, frameLabel, ownCode } from "./dashboard-checkpoint-report.js";

function addSample(totals: Map<string, number>, label: string, amount: number): void {
  const prior = totals.get(label);
  totals.set(label, prior === undefined ? amount : prior + amount);
}

type HeapNode = { id: number; callFrame: z.infer<typeof CallFrameSchema>; selfSize: number; children: HeapNode[] };
const HeapNodeSchema: z.ZodType<HeapNode> = z.lazy(() => z.strictObject({
  id: z.int().nonnegative(), callFrame: CallFrameSchema, selfSize: z.number().nonnegative(), children: z.array(HeapNodeSchema),
}));
const HeapProfileShape = z.strictObject({
  head: HeapNodeSchema,
  samples: z.array(z.strictObject({ nodeId: z.int().nonnegative(), size: z.number().positive(), ordinal: z.int().nonnegative() })).min(1),
});
const HeapAttemptSchema = z.strictObject({
  samples: z.int().positive(), missingNodes: z.int().nonnegative(), maxOrdinal: z.int().nonnegative(), maxTreeNodeId: z.int().nonnegative(),
  earliestMissing: z.strictObject({ ordinal: z.int().nonnegative(), nodeId: z.int().nonnegative() }).optional(),
}).nullable();
export const HeapAttemptsSchema = z.array(HeapAttemptSchema).min(1);
export type HeapAttempt = z.infer<typeof HeapAttemptSchema>;

function inspectSamples({ head, samples }: z.infer<typeof HeapProfileShape>) {
  const nodes = new Set<number>(), ordinals = new Set<number>();
  const duplicateNodes = new Set<number>();
  let maxTreeNodeId = 0, maxOrdinal = 0;
  const visit = (node: HeapNode) => {
    if (nodes.has(node.id)) duplicateNodes.add(node.id);
    nodes.add(node.id);
    maxTreeNodeId = Math.max(maxTreeNodeId, node.id);
    node.children.forEach(visit);
  };
  visit(head);
  let missing = 0, duplicates = 0, first: number | undefined, earliestMissing: { ordinal: number; nodeId: number } | undefined;
  for (const { nodeId, ordinal } of samples) {
    maxOrdinal = Math.max(maxOrdinal, ordinal);
    if (!nodes.has(nodeId)) {
      missing += 1;
      if (earliestMissing === undefined || ordinal < earliestMissing.ordinal) earliestMissing = { ordinal, nodeId };
      first ??= ordinal;
    }
    if (ordinals.has(ordinal)) {
      duplicates += 1;
      first ??= ordinal;
    }
    ordinals.add(ordinal);
  }
  return { duplicateNodes, missing, duplicates, first, maxOrdinal, maxTreeNodeId, earliestMissing };
}

export const HeapProfileSchema = HeapProfileShape.superRefine((profile, context) => {
  const { duplicateNodes, missing, duplicates, first } = inspectSamples(profile);
  for (const id of duplicateNodes) context.addIssue({ code: "custom", message: `duplicate heap node ${String(id)}` });
  if (first !== undefined) {
    const counts = `samples=${String(profile.samples.length)} missing-node=${String(missing)} duplicate-ordinal=${String(duplicates)}`;
    context.addIssue({ code: "custom", message: `invalid heap sample ${String(first)} ${counts}` });
  }
});

export function hasOnlyMissingNodeSamples(value: unknown): boolean {
  const shape = HeapProfileShape.safeParse(value);
  if (!shape.success) return false;
  const { duplicateNodes, missing, duplicates } = inspectSamples(shape.data);
  return duplicateNodes.size === 0 && duplicates === 0 && missing > 0 && missing < shape.data.samples.length;
}

export function readHeapAttempt(value: unknown): HeapAttempt {
  const shape = HeapProfileShape.safeParse(value);
  if (!shape.success) return null;
  const { missing, maxOrdinal, maxTreeNodeId, earliestMissing } = inspectSamples(shape.data);
  return { samples: shape.data.samples.length, missingNodes: missing, maxOrdinal, maxTreeNodeId, earliestMissing };
}

function attemptFigures(attempt: HeapAttempt): string {
  if (attempt === null) return "malformed";
  const { samples, missingNodes, maxOrdinal, maxTreeNodeId, earliestMissing } = attempt;
  const counts = `samples=${String(samples)} missing-node=${String(missingNodes)}`;
  if (earliestMissing === undefined) return counts;
  return `${counts} missing-ordinal=${String(earliestMissing.ordinal)} max-ordinal=${String(maxOrdinal)} missing-node-id=${String(earliestMissing.nodeId)} max-tree-node-id=${String(maxTreeNodeId)}`;
}

export function heapAttemptList(attempts: readonly HeapAttempt[]): string {
  return attempts.map((attempt, index) => `attempt ${String(index + 1)}: ${attemptFigures(attempt)}`).join("; ");
}

const MiB = 1024 * 1024;
const mib = (value: number) => `${(value / MiB).toFixed(1)} MiB`;

export function heapSites(value: unknown, checkout: string, limit = 6) {
  const own = ownCode(checkout), inclusive = new Map<string, number>(), self = new Map<string, number>();
  let totalBytes = 0;
  const visit = (node: HeapNode, stack: readonly string[]): void => {
    const label = frameLabel(node.callFrame, checkout);
    const next = label !== undefined && own(node.callFrame.url) && !stack.includes(label) ? [...stack, label] : stack;
    totalBytes += node.selfSize;
    addSample(self, label ?? "(root)", node.selfSize);
    for (const entry of next) addSample(inclusive, entry, node.selfSize);
    for (const child of node.children) visit(child, next);
  };
  visit(HeapProfileSchema.parse(value).head, []);
  const top = (sizes: Map<string, number>) => [...sizes].filter(entry => entry[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([name, size]) => `- ${mib(size)} \`${name}\``);
  return { totalBytes, inclusive: top(inclusive), self: top(self) };
}

export function heapBreakdownList(title: string, heap: HeapBreakdown): string {
  return [`**${title}: RSS ${mib(heap.rssBytes)}**`,
    `- main thread: heap ${mib(heap.heapUsedBytes)} used of ${mib(heap.heapTotalBytes)} committed, external ${mib(heap.externalBytes)}, of which array buffers ${mib(heap.arrayBuffersBytes)}`,
    ...heap.workers.map(worker => `- ${worker.name}: heap ${mib(worker.heapUsedBytes)} used of ${mib(worker.heapTotalBytes)} committed, external ${mib(worker.externalBytes)}`),
    `- outside the V8 heaps: ${mib(outsideHeaps(heap))}`].join("\n");
}

export function heapAttribution(profiles: readonly { moment: string; thread: string; profile: unknown }[], checkout: string): string {
  return profiles.map(({ moment, thread, profile }) => {
    const sites = heapSites(profile, checkout);
    return [`**Live heap at ${moment}, ${thread}: ${mib(sites.totalBytes)} sampled**`, "Own code, inclusive:", ...sites.inclusive,
      "Allocating function, self:", ...sites.self].join("\n");
  }).join("\n\n");
}
