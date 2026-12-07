import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import type { CommandReadbackVerification } from "./command-executor.js";
import type { DashboardClient } from "../../client/index.js";

type AffectedTarget = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"][number];

type RunTreeReadback = Readonly<{
  readRow: (runId: string) => Promise<QueueSurfaceWire | undefined>;
  root: QueueSurfaceWire;
  affected: readonly AffectedTarget[];
  unreadable: () => unknown;
  settled: (row: QueueSurfaceWire) => boolean;
}>;

export async function verifyRunTreeReadback(input: RunTreeReadback): Promise<CommandReadbackVerification> {
  const legal = new Map<string, QueueSurfaceWire>([[input.root.runId, input.root]]);
  for (const target of input.affected) {
    if (target.family !== "run") return { state: "mismatch", evidence: input.affected };
    let descendant = await input.readRow(target.runId);
    const path = new Map<string, QueueSurfaceWire>();
    while (descendant !== undefined && !legal.has(descendant.runId)) {
      const row = descendant;
      if (path.has(row.runId) || row.parent === null) return { state: "mismatch", evidence: [...path.values()] };
      path.set(row.runId, row);
      descendant = await input.readRow(row.parent.runId);
    }
    if (descendant === undefined) return { state: "mismatch", evidence: input.unreadable() };
    for (const [runId, row] of path) legal.set(runId, row);
  }
  const matches = input.affected.every(target => {
    const row = target.family === "run" ? legal.get(target.runId) : undefined;
    return row !== undefined && input.settled(row);
  });
  return { state: matches ? "matched" : "mismatch", evidence: [...legal.values()] };
}

type ResumeReadback = Readonly<{
  client: Pick<DashboardClient, "resumeCommandResult">;
  request: Readonly<{ commandId: string; target: Readonly<{ runId: string; expectedVersion: number }> }>;
  root: QueueSurfaceWire;
  affected: readonly AffectedTarget[];
  readRow: (runId: string) => Promise<QueueSurfaceWire | undefined>;
  unreadable: () => unknown;
}>;
type ResumeEvidence = Awaited<ReturnType<DashboardClient["resumeCommandResult"]>>;
type ResumeChange = Extract<ResumeEvidence, { state: "recorded" }>["changes"][number];

function resumeEvidenceBound(evidence: ResumeEvidence, request: ResumeReadback["request"]): evidence is Extract<ResumeEvidence, { state: "recorded" }> {
  return evidence.state === "recorded" && evidence.commandId === request.commandId && evidence.target.runId === request.target.runId
    && evidence.target.expectedVersion === request.target.expectedVersion;
}

function resumeScopeMatches(changes: ReadonlyMap<string, ResumeChange>, input: ResumeReadback): boolean {
  const reported = new Set<string>(input.affected.map(target => target.family === "run" ? target.runId : ""));
  if (reported.size !== input.affected.length || reported.size !== changes.size || [...reported].some(runId => !changes.has(runId))) return false;
  if (input.root.parent !== null && changes.size !== 1) return false;
  return changes.get(input.root.runId)?.before === input.request.target.expectedVersion;
}

export async function verifyResumeReadback(input: ResumeReadback): Promise<CommandReadbackVerification> {
  const evidence = await input.client.resumeCommandResult(input.request.commandId);
  if (!resumeEvidenceBound(evidence, input.request)) return { state: "mismatch", evidence };
  const changes = new Map<string, ResumeChange>(evidence.changes.map(change => [change.runId, change]));
  if (!resumeScopeMatches(changes, input)) return { state: "mismatch", evidence: { evidence, affected: input.affected } };
  return verifyRunTreeReadback({ readRow: input.readRow, root: input.root, affected: input.affected, unreadable: input.unreadable,
    settled: row => {
      const change = changes.get(row.runId);
      return change !== undefined && row.pause === undefined && row.rowRevision >= change.after;
    } });
}
