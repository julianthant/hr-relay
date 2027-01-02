import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { DashboardClient } from "../../client/index.js";
import { affectedTargets, matchedWhen, mismatch, onlyRunAffected, type CommandReply, type RunRequest } from "./command-effect-reply.js";
import type { CommandReadbackVerification } from "./command-executor.js";

type ParkedCheckRequest = Extract<DashboardCommandRequest, { family: "worker-browser"; type: "check-parked-write" }>;

function checkAffected({ target }: ParkedCheckRequest, reply: CommandReply): boolean {
  const targets = affectedTargets(reply);
  return targets?.length === 2 && targets.some(affected => affected.family === "run" && affected.runId === target.runId)
    && targets.some(affected => affected.family === "worker-browser" && affected.workerId === target.workerId);
}

function checkedRunMatches({ target }: ParkedCheckRequest, detail: RunDetailWire): boolean {
  return detail.runId === target.runId && detail.rowRevision.valueOf() === target.runVersion.valueOf() && detail.header.traceId === target.traceId
    && detail.header.attempt === target.runAttempt && detail.header.workflowId === target.workflowId && detail.availableSections.includes("parked-write");
}

export async function verifyParkedCheck(client: DashboardClient, request: ParkedCheckRequest, reply: CommandReply): Promise<CommandReadbackVerification> {
  if (!checkAffected(request, reply)) return mismatch(reply);
  const { target } = request;
  const detail = await client.runDetail(target.runId);
  if (!checkedRunMatches(request, detail)) return mismatch(detail);
  const section = await client.runSection(target.runId, "parked-write");
  if (section.section !== "parked-write") return mismatch(section);
  const write = section.payload, observed = write.lastCheck;
  return write.runId === target.runId && write.writeIntentId === target.writeIntentId
    && write.generation === target.intentGeneration && write.runAttempt === target.runAttempt
    && observed?.commandId === request.commandId && observed.requestedBy === request.requestedBy && observed.held
    && canonicalJsonStringify(observed.target) === canonicalJsonStringify(target) ? { state: "matched", evidence: observed } : mismatch(section);
}

function saveAnswerOption(request: DashboardCommandRequest): "saved" | "not-saved" | undefined {
  if (request.family !== "run") return undefined;
  if (request.type === "answer-parked-write") return request.payload.choice;
  if (request.type === "resolve-write-absent") return "not-saved";
  return undefined;
}

export function cancelledSaveSettlementFor(request: DashboardCommandRequest, detail: RunDetailWire | undefined) {
  const settlement = detail?.cancelledSaveSettlement;
  if (settlement === undefined || detail?.cancellation === undefined || request.family !== "run" || !("writeAttemptId" in request.target)) return undefined;
  const { runId, expectedVersion, writeAttemptId } = request.target;
  return detail.runId === runId && detail.rowRevision >= expectedVersion && settlement.runId === runId
    && settlement.commandId === request.commandId && settlement.requestedBy === request.requestedBy
    && settlement.writeAttemptId === writeAttemptId && settlement.optionId === saveAnswerOption(request) ? settlement : undefined;
}

export async function verifyWriteDecision(client: DashboardClient, request: RunRequest, reply: CommandReply): Promise<CommandReadbackVerification> {
  const { runId, expectedVersion } = request.target;
  if (!onlyRunAffected(reply, runId)) return mismatch(reply);
  const detail = await client.runDetail(runId);
  if (saveAnswerOption(request) !== undefined && detail.header?.status === "cancelled") {
    const settlement = cancelledSaveSettlementFor(request, detail);
    return settlement === undefined ? mismatch(detail) : { state: "matched", evidence: settlement };
  }
  return matchedWhen(detail.runId === runId && detail.rowRevision > expectedVersion, detail);
}
