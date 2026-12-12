import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import { lifecycleCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import type { DashboardClient } from "../../client/index.js";
import { affectedTargets, matchedWhen, mismatch, type AffectedTarget, type CommandReply, type RunRequest } from "./command-effect-reply.js";
import type { CommandReadbackVerification } from "./command-executor.js";
import type { QueueReadback } from "./queue-readback.js";
import { verifyResumeReadback, verifyRunTreeReadback } from "./run-tree-readback.js";

type RunEffect = Readonly<{ client: DashboardClient; request: RunRequest; root: QueueSurfaceWire; queue: QueueReadback; affected: readonly AffectedTarget[] }>;

export async function verifyDelete(client: DashboardClient, request: RunRequest, reply: CommandReply): Promise<CommandReadbackVerification> {
  const targets = affectedTargets(reply);
  if (targets === undefined) return mismatch(reply);
  const expected = lifecycleCommandId("operator-delete", request.commandId);
  const histories = [];
  for (const target of targets) {
    if (target.family !== "run") return mismatch(reply);
    const history = await client.itemAttemptHistory(target.runId);
    histories.push(history);
    if (!("selected" in history) || history.selected.state !== "deleted" || history.selected.commandId !== expected) return mismatch(histories);
  }
  return { state: "matched", evidence: histories };
}

function renameLanded(root: QueueSurfaceWire, request: Extract<RunRequest, { type: "rename" }>): boolean {
  const name = request.payload.displayName.trim();
  const nameMatches = name.length === 0 ? root.displayName.state === "absent"
    : root.displayName.state === "present" && root.displayName.value === name;
  return root.rowRevision === request.target.expectedVersion + 1 && nameMatches;
}

function verifyPause({ request, root }: RunEffect): CommandReadbackVerification {
  return matchedWhen(root.rowRevision >= request.target.expectedVersion
    && root.pause?.commandId === lifecycleCommandId("operator-pause", request.commandId), root);
}

async function verifyResume({ client, request, root, queue, affected }: RunEffect): Promise<CommandReadbackVerification> {
  if (root.pause !== undefined || root.rowRevision <= request.target.expectedVersion) return mismatch(root);
  return verifyResumeReadback({ client, request, root, affected, readRow: queue.readRow, unreadable: queue.days });
}

async function verifyCancel({ request, root, queue, affected }: RunEffect): Promise<CommandReadbackVerification> {
  const cancelled = await verifyRunTreeReadback({ readRow: queue.readRow, root, affected, unreadable: queue.days,
    settled: row => row.status === "cancelled" || row.status === "cancelling" });
  return cancelled.state === "matched" && root.rowRevision <= request.target.expectedVersion ? mismatch(cancelled.evidence) : cancelled;
}

export async function verifyRunRow(client: DashboardClient, request: RunRequest, reply: CommandReply, queue: QueueReadback): Promise<CommandReadbackVerification> {
  const root = await queue.readRow(request.target.runId);
  if (root === undefined) return mismatch(queue.days());
  const effect = { client, request, root, queue, affected: affectedTargets(reply) ?? [{ family: "run" as const, runId: request.target.runId }] };
  switch (request.type) {
    case "rename": return matchedWhen(renameLanded(root, request), root);
    case "pause": return verifyPause(effect);
    case "resume": return verifyResume(effect);
    case "bump": return matchedWhen(root.rowRevision >= request.target.expectedVersion && root.priority === "interactive", root);
    case "cancel": return verifyCancel(effect);
    default: return mismatch(root);
  }
}
