import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { deriveStableUuid } from "../../../rules/identity/stable-uuid.js";
import type { DashboardClient } from "../../client/index.js";
import { workbookReferenceMatchesReplay } from "../../surfaces/run-detail/logs/workbook-write-model.js";
import { affectedTargets, matchedWhen, mismatch, onlyRunAffected, type CommandReply, type RunRequest } from "./command-effect-reply.js";
import type { CommandReadbackVerification } from "./command-executor.js";

type ReferenceRowRequest = Extract<RunRequest, { type: "resolve-workbook-reference-row" }>;
type WorkbookRowRequest = Extract<RunRequest, { type: "resolve-workbook-row" }>;

function referenceRowAffected({ target: { runId, gateId } }: ReferenceRowRequest, reply: CommandReply): boolean {
  const targets = affectedTargets(reply);
  return targets?.length === 2 && targets.some(target => target.family === "run" && target.runId === runId)
    && targets.some(target => target.family === "gate" && target.runId === runId && target.gateId === gateId);
}

async function readWorkbookWrites(client: DashboardClient, target: RunRequest["target"]) {
  const detail = await client.runDetail(target.runId);
  if (detail.runId !== target.runId || detail.rowRevision.valueOf() < target.expectedVersion.valueOf()
    || !detail.availableSections.includes("workbook-writes")) return { state: "refused" as const, evidence: detail };
  const section = await client.runSection(target.runId, "workbook-writes");
  return section.section === "workbook-writes" ? { state: "read" as const, detail, section } : { state: "refused" as const, evidence: section };
}

export async function verifyReferenceRow(client: DashboardClient, request: ReferenceRowRequest, reply: CommandReply): Promise<CommandReadbackVerification> {
  if (!referenceRowAffected(request, reply)) return mismatch(reply);
  const read = await readWorkbookWrites(client, request.target);
  if (read.state === "refused") return mismatch(read.evidence);
  const { detail, section } = read, { target } = request;
  if (section.payload.runId !== target.runId) return mismatch(section);
  const choice = section.payload.referenceChoices?.find(candidate => candidate.libraryId === target.libraryId && candidate.typeId === target.typeId
    && candidate.referenceDigest === target.referenceDigest && candidate.key === target.key);
  return matchedWhen(choice !== undefined && workbookReferenceMatchesReplay(choice, request, detail), section);
}

export async function verifyWorkbookRow(client: DashboardClient, request: WorkbookRowRequest, reply: CommandReply): Promise<CommandReadbackVerification> {
  const { target } = request;
  if (!onlyRunAffected(reply, target.runId)) return mismatch(reply);
  const read = await readWorkbookWrites(client, target);
  if (read.state === "refused") return mismatch(read.evidence);
  const operation = (operationId: string) => read.section.payload.operations.find(candidate => candidate.receipt.libraryId === target.libraryId
    && candidate.receipt.operationId === operationId);
  const original = operation(target.operationId);
  const resolution = operation(deriveStableUuid("run-workbook-row-resolution", request.commandId));
  return matchedWhen(original?.resolution.state === "resolved" && sha256Hex(canonicalJsonStringify(original.receipt)) === target.receiptDigest
    && resolution?.receipt.state === "applied" && resolution.receipt.version === target.workbookVersion + 1, read.section);
}
