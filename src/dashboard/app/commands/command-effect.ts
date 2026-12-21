import type { DashboardDayWire, QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import type { CommandResult, DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { DashboardClient } from "../../client/index.js";
import type { WorkflowCatalogEntry } from "../../surfaces/workflows/workflow-catalog-model.js";
import { affectedTargets, matchedWhen, mismatch, type CommandReply, type RunRequest } from "./command-effect-reply.js";
import type { CommandReadbackVerification } from "./command-executor.js";
import { readbackClient } from "./command-readback.js";
import { verifyParkedCheck, verifyWriteDecision } from "./parked-write-effect.js";
import { openQueueReadback } from "./queue-readback.js";
import { verifyRetry } from "./retry-effect.js";
import { verifyDelete, verifyRunRow } from "./run-effect.js";
import { verifyReferenceRow, verifyWorkbookRow } from "./workbook-effect.js";

type RequestOf<Family extends DashboardCommandRequest["family"]> = Extract<DashboardCommandRequest, { family: Family }>;
type NotificationReceipt = NonNullable<Extract<CommandResult, { affectedTargets: unknown }>["notificationReceipt"]>;

async function verifyApplication(client: DashboardClient, request: RequestOf<"application">, reply: CommandReply): Promise<CommandReadbackVerification> {
  const current = await client.applicationLifecycle();
  const { runtimeGeneration } = request.target, targets = affectedTargets(reply);
  if (targets?.length !== 1 || targets[0]?.family !== "application" || targets[0].runtimeGeneration !== runtimeGeneration
    || current.runtimeGeneration !== runtimeGeneration) return mismatch(current);
  for (const target of request.payload.targets) {
    const row = current.targets.find(candidate => candidate.runId === target.runId);
    if (row !== undefined) {
      if (row.expectedVersion < target.expectedVersion || row.pause === undefined && row.pauseUnavailable !== true) return mismatch(current);
      continue;
    }
    const detail = await client.runDetail(target.runId);
    if (detail.runId !== target.runId || detail.rowRevision < target.expectedVersion || !isTerminalQueueStatus(detail.header.status)) return mismatch(detail);
  }
  return { state: "matched", evidence: current };
}

function snoozeMatches(request: RequestOf<"notification">, { snoozedUntil }: NotificationReceipt): boolean {
  if (request.type !== "notification-snooze" && request.type !== "notification-snooze-all") return snoozedUntil === undefined;
  return snoozedUntil !== undefined && Date.parse(snoozedUntil) > Date.parse(request.requestedAt);
}

function receiptChangesMatch({ target }: RequestOf<"notification">, { changes }: NotificationReceipt): boolean {
  const members = "members" in target ? target.members : [target];
  const count = "matchingCount" in target ? target.matchingCount : 1;
  const expected = new Map(members.map(member => [member.notificationId, member.expectedVersion]));
  return changes.length === count && changes.every(change => {
    const before = expected.get(change.notificationId);
    return before !== undefined && change.revision === before + 1 && expected.delete(change.notificationId);
  });
}

function verifyNotification(request: RequestOf<"notification">, reply: CommandReply): CommandReadbackVerification {
  if (!("state" in reply) || (reply.state !== "applied" && reply.state !== "already-applied")) return mismatch(reply);
  const receipt = reply.notificationReceipt;
  if (reply.commandId !== request.commandId || receipt === undefined || receipt.actorId !== request.target.actorId
    || request.target.actorId !== request.requestedBy) return mismatch(reply);
  return snoozeMatches(request, receipt) && receiptChangesMatch(request, receipt) ? { state: "matched", evidence: receipt } : mismatch(reply);
}

function gateDecision(request: RequestOf<"gate">): unknown {
  if (request.type === "answer-gate-arm") return "approved";
  const value: unknown = request.type === "answer-identity-gate" ? request.payload : request.payload.result.value;
  return typeof value === "object" && value !== null && "decision" in value ? value.decision : undefined;
}

async function verifyGate(client: DashboardClient, request: RequestOf<"gate">): Promise<CommandReadbackVerification> {
  const detail = await client.runDetail(request.target.runId), { gate } = detail;
  return matchedWhen(detail.rowRevision > request.target.expectedVersion && gate.state === "resolved"
    && gate.nodeId !== undefined && String(gate.nodeId) === String(request.target.gateId) && gate.resolvedBy === request.requestedBy
    && gate.resolution === gateDecision(request), detail);
}

function verifyGrouping(current: DashboardDayWire, { target, payload }: RequestOf<"workflow-batch">): CommandReadbackVerification {
  const sessions = current.queueSurfaces.flatMap(({ session }) => session.state === "present" && session.sessionId === target.batchId ? [session] : []);
  return matchedWhen(sessions.length > 0 && sessions.every(({ presentation }) => presentation?.version === target.expectedVersion + 1
    && presentation.groupInQueue === payload.groupInQueue), current);
}

async function verifyRun(client: DashboardClient, request: RunRequest, reply: CommandReply, {
  day, standalone, workflow,
}: Readonly<{ day: string; standalone?: QueueSurfaceWire | undefined; workflow?: WorkflowCatalogEntry | undefined }>): Promise<CommandReadbackVerification> {
  switch (request.type) {
    case "resolve-workbook-reference-row": return verifyReferenceRow(client, request, reply);
    case "resolve-workbook-row": return verifyWorkbookRow(client, request, reply);
    case "recheck-write": case "resolve-write-absent": case "fail-read-back": return verifyWriteDecision(client, request, reply);
    case "retry": return verifyRetry(client, request, reply, { openQueue: () => openQueueReadback(client, day), standalone, workflow });
    case "delete": return verifyDelete(client, request, reply);
    default: return verifyRunRow(client, request, reply, await openQueueReadback(client, day));
  }
}

export async function verifyShellCommandEffect(
  served: DashboardClient, scope: string | Readonly<{ day: string; standalone: QueueSurfaceWire; workflow?: WorkflowCatalogEntry | undefined }>, request: DashboardCommandRequest, reply: CommandReply,
): Promise<CommandReadbackVerification> {
  const client = readbackClient(served);
  const day = typeof scope === "string" ? scope : scope.day;
  switch (request.family) {
    case "run": return verifyRun(client, request, reply, typeof scope === "string" ? { day } : scope);
    case "application": return verifyApplication(client, request, reply);
    case "notification": return verifyNotification(request, reply);
    case "gate": return verifyGate(client, request);
    case "workflow-batch": return verifyGrouping((await openQueueReadback(client, day)).current, request);
    case "worker-browser": return request.type === "check-parked-write" ? verifyParkedCheck(client, request, reply) : mismatch(request);
    default: return mismatch(request);
  }
}
