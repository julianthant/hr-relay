import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { DashboardClient } from "../../client/index.js";
import type { WorkflowCatalogEntry } from "../../surfaces/workflows/workflow-catalog-model.js";
import { affectedTargets, mismatch, matchedWhen, type CommandReply, type RunRequest } from "./command-effect-reply.js";
import type { CommandReadbackVerification } from "./command-executor.js";
import type { QueueReadback } from "./queue-readback.js";
import { batchMemberRetrySourceMatches, childRetrySourceMatches, standaloneRetrySourceMatches } from "./retry-source.js";

interface RetriedRun { readonly source: RunDetailWire; readonly next: RunDetailWire }
type RetryRead = Readonly<{ state: "settled"; verification: CommandReadbackVerification }> | Readonly<{ state: "batch"; retried: RetriedRun }>;

const settled = (verification: CommandReadbackVerification): RetryRead => ({ state: "settled", verification });

function retriedRunIds(runId: string, reply: CommandReply): readonly string[] | undefined {
  const targets = affectedTargets(reply);
  if (targets === undefined || ![2, 3].includes(targets.length)) return undefined;
  const ids = targets.flatMap(target => target.family === "run" ? [target.runId] : []);
  return ids.length === targets.length && ids.some(id => id === runId) && new Set(ids).size === ids.length ? ids : undefined;
}

function replacementMatches({ source, next }: RetriedRun, nextId: string): boolean {
  return next.runId === nextId && next.header.runId === nextId && next.header.retryOf === source.runId
    && next.header.parentRunId === source.header.parentRunId && next.header.workflowId === source.header.workflowId && next.header.attempt > source.header.attempt;
}

async function readRetry(client: DashboardClient, { target, source: origin }: RunRequest, reply: CommandReply, proof: Readonly<{ standalone?: QueueSurfaceWire | undefined; workflow?: WorkflowCatalogEntry | undefined }>): Promise<RetryRead> {
  const { standalone, workflow } = proof;
  const ids = retriedRunIds(target.runId, reply);
  if (ids === undefined) return settled(mismatch(reply));
  const source = await client.runDetail(target.runId);
  if (source.runId !== target.runId || source.header.runId !== target.runId) return settled(mismatch(source));
  const parentId = source.header.parentRunId;
  const [nextId, ...others] = ids.filter(id => id !== target.runId && id !== parentId);
  if (nextId === undefined || others.length > 0) return settled(mismatch(reply));
  const next = await client.runDetail(nextId), retried = { source, next }, details = [source, next];
  if (!replacementMatches(retried, nextId)) return settled(mismatch(details));
  if (standalone !== undefined) return settled(matchedWhen((origin === "run-detail" || origin === "queue" && standalone.status === "cancelled") && ids.length === 2
    && standaloneRetrySourceMatches(standalone, source, target, workflow), details));
  if (parentId !== undefined) return settled(matchedWhen(childRetrySourceMatches(source, target), details));
  return source.rowRevision.valueOf() === target.expectedVersion.valueOf() && source.header.status === "failed"
    ? { state: "batch", retried } : settled(mismatch(details));
}

function batchSourceMatches(root: QueueSurfaceWire, { source }: RetriedRun, request: RunRequest): boolean {
  return batchMemberRetrySourceMatches(root, request.target) && root.workflowId === source.header.workflowId
    && root.traceId === source.header.traceId && root.attempt === source.header.attempt && root.session.state === "present";
}

function batchReplacementMatches(next: QueueSurfaceWire, root: QueueSurfaceWire, replacement: RunDetailWire): boolean {
  return next.parent === null && next.workflowId === root.workflowId && next.itemId === root.itemId
    && next.traceId === replacement.header.traceId && next.attempt === replacement.header.attempt && next.attempt > root.attempt
    && next.session.state === "present" && root.session.state === "present" && next.session.sessionId === root.session.sessionId;
}

export async function verifyRetry(client: DashboardClient, request: RunRequest, reply: CommandReply, {
  openQueue, standalone, workflow,
}: Readonly<{ openQueue: () => Promise<QueueReadback>; standalone?: QueueSurfaceWire | undefined; workflow?: WorkflowCatalogEntry | undefined }>): Promise<CommandReadbackVerification> {
  const read = await readRetry(client, request, reply, { standalone, workflow });
  if (read.state === "settled") return read.verification;
  const { retried } = read;
  const queue = await openQueue();
  const root = await queue.readRow(request.target.runId);
  if (root === undefined) return mismatch(queue.days());
  if (!batchSourceMatches(root, retried, request)) return mismatch(root);
  const next = await queue.readRow(retried.next.runId);
  return next !== undefined && batchReplacementMatches(next, root, retried.next)
    ? { state: "matched", evidence: { details: [retried.source, retried.next], rows: [root, next] } } : mismatch(next);
}
