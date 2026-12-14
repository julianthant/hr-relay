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
function inspectSamples({ head, samples }: z.infer<typeof HeapProfileShape>) {
  const nodes = new Set<number>(), ordinals = new Set<number>();
  const duplicateNodes = new Set<number>();
  const visit = (node: HeapNode) => {
    if (nodes.has(node.id)) duplicateNodes.add(node.id);
    nodes.add(node.id);
    node.children.forEach(visit);
  };
  visit(head);
  let missing = 0, duplicates = 0, first: number | undefined;
  for (const { nodeId, ordinal } of samples) {
    if (!nodes.has(nodeId)) {
      missing += 1;
      first ??= ordinal;
    }
    if (ordinals.has(ordinal)) {
      duplicates += 1;
      first ??= ordinal;
    }
    ordinals.add(ordinal);
  }
  return { duplicateNodes, missing, duplicates, first };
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
