import type { z } from "zod";
import { ITEM_ATTEMPT_HISTORY_MAX_LIMIT, type ItemAttemptHistoryRun } from "../../../models/dashboard/item-attempt-history.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { StartPlanWire } from "../../../models/dashboard/start-plan.js";
import type { CommandResult, StartCommandRequestSchema } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandOutcome, CommandReadbackVerification } from "../../app/commands/command-executor.js";
import type { DashboardClient } from "../../client/index.js";

type ReadbackClient = Pick<DashboardClient, "dashboardDay" | "itemAttemptHistory">;
export type LaunchFinalCommand = z.infer<typeof StartCommandRequestSchema>;
export type LaunchVerificationPlan = Readonly<Pick<StartPlanWire, "startPlanId" | "workflowId" | "expectedVersion" | "plannedBy" | "dryRun" | "fingerprints">
  & { planned: readonly Pick<StartPlanWire["planned"][number], "supersedeTargets">[] }>;
type LiveRun = Extract<ItemAttemptHistoryRun, { disposition: "live" }>;
type Mismatch = Readonly<{ state: "mismatch"; evidence: unknown }>;
type ReplyTargets = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"];
type SupersedeTarget = NonNullable<LaunchVerificationPlan["planned"][number]["supersedeTargets"]>[number];
type DaySnapshot = Awaited<ReturnType<ReadbackClient["dashboardDay"]>>;
type LaunchReceipt = "interrupted" | "recorded" | "queued" | "confirmed";
type RunReadback = Readonly<{
  command: LaunchFinalCommand;
  plan: LaunchVerificationPlan | undefined;
  runs: readonly string[];
  liveRuns: ReadonlyMap<string, LiveRun>;
  snapshots: readonly DaySnapshot[];
}>;

function mismatch(evidence: unknown): Mismatch {
  return { state: "mismatch", evidence };
}

function startTargetMatches(command: LaunchFinalCommand, targets: ReplyTargets): boolean {
  const starts = targets.filter(target => target.family === "start");
  const target = starts[0];
  return starts.length === 1 && target?.workflowId === command.target.workflowId && target.startPlanId === command.target.startPlanId
    && target.expectedVersion === command.target.expectedVersion && targets.every(entry => entry.family === "start" || entry.family === "run");
}

function planMatchesCommand(plan: LaunchVerificationPlan | undefined, command: LaunchFinalCommand): boolean {
  if (plan === undefined) return true;
  return plan.startPlanId === command.target.startPlanId && plan.workflowId === command.target.workflowId
    && plan.plannedBy === command.requestedBy && plan.expectedVersion === command.target.expectedVersion
    && canonicalJsonStringify(plan.fingerprints) === canonicalJsonStringify(command.payload);
}

type HistoryPage = Awaited<ReturnType<ReadbackClient["itemAttemptHistory"]>>;

function historySelected(history: HistoryPage, runId: string, command: LaunchFinalCommand, offset: number) {
  if (history.state !== "available" || history.selected.state !== "present" || history.selected.runId !== runId
    || history.selected.workflowId !== command.target.workflowId || history.page.offset !== offset) return undefined;
  return history.selected;
}

function liveEntryOf(history: Extract<HistoryPage, { state: "available" }>, runId: string, selected: NonNullable<ReturnType<typeof historySelected>>): LiveRun | Mismatch | undefined {
  const entries = history.page.entries.filter(entry => entry.runId === runId);
  if (entries.length === 0) return undefined;
  const entry = entries[0];
  if (entries.length !== 1 || entry?.disposition !== "live" || entry.workflowId !== selected.workflowId
    || entry.itemId !== selected.itemId || entry.attempt !== selected.attempt || entry.rowRevision !== selected.rowRevision) return mismatch(history);
  return entry;
}

async function readLiveRun(client: ReadbackClient, runId: string, command: LaunchFinalCommand): Promise<LiveRun | Mismatch> {
  let cursor: string | undefined;
  let offset = 0;
  do {
    const history = await client.itemAttemptHistory(runId, { limit: ITEM_ATTEMPT_HISTORY_MAX_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
    const selected = historySelected(history, runId, command, offset);
    if (selected === undefined || history.state !== "available") return mismatch(history);
    const found = liveEntryOf(history, runId, selected);
    if (found !== undefined) return found;
    if (history.page.nextCursor !== null && history.page.entries.length === 0) return mismatch(history);
    offset += history.page.entries.length;
    cursor = history.page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return mismatch({ runId });
}

function originMatches(row: QueueSurfaceWire, command: LaunchFinalCommand): boolean {
  return row.session.state === "present" && row.session.origin?.kind === "start-plan" && row.session.origin.startPlanId === command.target.startPlanId
    && row.session.origin.actorId === command.requestedBy;
}

function supersededRowMatches(row: QueueSurfaceWire, prior: SupersedeTarget | undefined): boolean {
  return prior !== undefined && row.traceId === prior.traceId && row.attempt === prior.attempt && row.rowRevision === prior.version + 1 && row.status === "cancelled";
}

function createdRowMatches(row: QueueSurfaceWire, { command, plan }: RunReadback, rootIds: ReadonlySet<string>): boolean {
  return row.actorId === command.requestedBy && row.configFingerprint === command.payload.configFingerprint
    && row.descriptorHash === command.payload.descriptorFingerprint && (plan === undefined || row.dryRun === plan.dryRun)
    && (row.parent === null || rootIds.has(row.parent.runId));
}

function runRowMatches(runId: string, readback: RunReadback, rootIds: ReadonlySet<string>, superseded: readonly SupersedeTarget[]): boolean {
  const { command, liveRuns, snapshots } = readback;
  const entry = liveRuns.get(runId);
  const row = snapshots.find(snapshot => snapshot.day.valueOf() === entry?.partitionDay.valueOf())?.queueSurfaces.find(candidate => candidate.runId === runId);
  if (row === undefined || entry === undefined || row.workflowId !== command.target.workflowId || row.itemId !== entry.itemId
    || row.attempt !== entry.attempt || row.rowRevision.valueOf() < entry.rowRevision.valueOf()) return false;
  if (originMatches(row, command)) return createdRowMatches(row, readback, rootIds);
  return supersededRowMatches(row, superseded.find(target => target.runId === runId));
}

function rootReceipt(row: QueueSurfaceWire): LaunchReceipt {
  if (row.failedLaunch === true) return "interrupted";
  switch (row.status) {
    case "queued": return "queued";
    case "cancelled": return "recorded";
    case "running":
    case "cancelling":
    case "awaiting-approval":
    case "done":
    case "failed":
    case "partial": return "confirmed";
    case "blocked":
    case "interrupted":
      return row.pipeline.some(step => step.state !== "pending" && step.state !== "skipped") ? "confirmed" : "recorded";
  }
}

function queueReadback(readback: RunReadback, reply: CommandResult): CommandReadbackVerification {
  const { command, plan, runs, liveRuns, snapshots } = readback;
  const rows = snapshots.flatMap(snapshot => snapshot.queueSurfaces);
  const evidence = { reply, snapshots, liveRuns: [...liveRuns.values()] };
  const roots = rows.filter(row => originMatches(row, command) && row.parent === null);
  const rootIds = new Set(roots.map(row => row.runId));
  if (roots.length === 0 || roots.some(row => !runs.includes(row.runId)) || (plan !== undefined && roots.length !== plan.planned.length)) return mismatch(evidence);
  const superseded = plan?.planned.flatMap(entry => entry.supersedeTargets ?? []) ?? [];
  if (!runs.every(runId => runRowMatches(runId, readback, rootIds, superseded)) || superseded.some(target => !runs.includes(target.runId))) return mismatch(evidence);
  const receipts = roots.map(rootReceipt);
  const receipt = receipts.includes("interrupted") ? "interrupted" : receipts.includes("recorded") ? "recorded"
    : receipts.includes("queued") ? "queued" : "confirmed";
  return { state: "matched", evidence: { ...evidence, createdRuns: roots.map(row => row.runId), receipt } };
}

export function launchReceipt(outcome: CommandOutcome | undefined): LaunchReceipt {
  const evidence = outcome?.kind === "confirmed" ? outcome.readback : undefined;
  if (typeof evidence !== "object" || evidence === null || !("receipt" in evidence)) return "recorded";
  const { receipt } = evidence;
  return receipt === "interrupted" || receipt === "queued" || receipt === "confirmed" ? receipt : "recorded";
}

export async function verifyRunLaunchReadback(client: ReadbackClient, command: LaunchFinalCommand, reply: CommandResult, plan?: LaunchVerificationPlan): Promise<CommandReadbackVerification> {
  if (reply.state !== "applied" && reply.state !== "already-applied") return mismatch(reply);
  const targets = reply.affectedTargets;
  if (!startTargetMatches(command, targets)) return mismatch(reply);
  if (!planMatchesCommand(plan, command)) return mismatch(plan);
  const runs = targets.filter(target => target.family === "run").map(target => target.runId);
  if (runs.length === 0 || new Set(runs).size !== runs.length) return mismatch(reply);
  const liveRuns = new Map<string, LiveRun>();
  for (const runId of runs) {
    const found = await readLiveRun(client, runId, command);
    if ("evidence" in found) return found;
    liveRuns.set(runId, found);
  }
  const snapshots = await Promise.all([...new Set([...liveRuns.values()].map(entry => entry.partitionDay))].map(day => client.dashboardDay(day)));
  return queueReadback({ command, plan, runs, liveRuns, snapshots }, reply);
}
