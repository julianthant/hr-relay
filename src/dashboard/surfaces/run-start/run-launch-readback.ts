import { ITEM_ATTEMPT_HISTORY_MAX_LIMIT, type ItemAttemptHistoryRun } from "../../../models/dashboard/item-attempt-history.js";
import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import { TERMINAL_QUEUE_STATUSES } from "../../../models/dashboard/queue-fields.js";
import type { RunHistoryTarget } from "../../../models/dashboard/run-history.js";
import { startCommandFingerprint, StartCommandResultWireSchema } from "../../../models/dashboard/start-command-result.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../../client/index.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { readLaunchRecovery, readLaunchVerificationPlan, type LaunchFinalCommand as StartCommand, type LaunchVerificationPlan } from "./run-launch-recovery.js";

type ReadbackClient = Pick<DashboardClient, "dashboardDay" | "itemAttemptHistory">;
type LiveRun = Extract<ItemAttemptHistoryRun, { disposition: "live" }>;
type Mismatch = Readonly<{ state: "mismatch"; evidence: unknown }>;
type ReplyTargets = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"];
type SupersedeTarget = NonNullable<LaunchVerificationPlan["planned"][number]["supersedeTargets"]>[number];
type DaySnapshot = Awaited<ReturnType<ReadbackClient["dashboardDay"]>>;
type HistoryPage = Awaited<ReturnType<ReadbackClient["itemAttemptHistory"]>>;
export type RecoveredStart = Readonly<{ runId: string; partitionDay: string; count: number }>;
type RunReadback = Readonly<{ command: StartCommand; plan: LaunchVerificationPlan | undefined; runs: readonly string[]; liveRuns: ReadonlyMap<string, LiveRun>; snapshots: readonly DaySnapshot[]; authenticated: boolean }>;

function mismatch(evidence: unknown): Mismatch {
  return { state: "mismatch", evidence };
}
function startTargetMatches(command: StartCommand, targets: ReplyTargets): boolean {
  const starts = targets.filter(target => target.family === "start");
  const target = starts[0];
  return starts.length === 1 && target?.workflowId === command.target.workflowId && target.startPlanId === command.target.startPlanId
    && target.expectedVersion === command.target.expectedVersion && targets.every(entry => entry.family === "start" || entry.family === "run");
}

function planMatchesCommand(plan: LaunchVerificationPlan | undefined, command: StartCommand): boolean {
  if (plan === undefined) return true;
  return plan.startPlanId === command.target.startPlanId && plan.workflowId === command.target.workflowId
    && plan.plannedBy === command.requestedBy && plan.expectedVersion === command.target.expectedVersion
    && canonicalJsonStringify(plan.fingerprints) === canonicalJsonStringify(command.payload);
}

function historySelected(history: HistoryPage, runId: string, command: StartCommand, offset: number) {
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

async function readLiveRun(client: ReadbackClient, runId: string, command: StartCommand, signal?: AbortSignal): Promise<LiveRun | Mismatch> {
  let cursor: string | undefined;
  let offset = 0;
  do {
    const history = await client.itemAttemptHistory(runId, { limit: ITEM_ATTEMPT_HISTORY_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }), ...(signal === undefined ? {} : { signal }) });
    signal?.throwIfAborted();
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

function originMatches(row: QueueSurfaceWire, command: StartCommand): boolean {
  return row.session.state === "present" && row.session.origin?.kind === "start-plan" && row.session.origin.startPlanId === command.target.startPlanId
    && row.session.origin.actorId === command.requestedBy;
}
function supersededRowMatches(row: QueueSurfaceWire, prior: SupersedeTarget, confirmedRevision: number | undefined): boolean {
  const transitionRevision = prior.version + 1;
  return row.traceId === prior.traceId && row.attempt === prior.attempt && row.status === "cancelled"
    && (row.rowRevision === transitionRevision || (row.rowRevision > transitionRevision && row.rowRevision === confirmedRevision));
}
function createdRowMatches(row: QueueSurfaceWire, { command, plan }: RunReadback, rootIds: ReadonlySet<string>): boolean {
  return row.actorId === command.requestedBy && row.configFingerprint === command.payload.configFingerprint
    && row.descriptorHash === command.payload.descriptorFingerprint && (plan === undefined || row.dryRun === plan.dryRun)
    && (row.parent === null || rootIds.has(row.parent.runId));
}
function runRowMatches(runId: string, readback: RunReadback, rootIds: ReadonlySet<string>, superseded: readonly SupersedeTarget[]): boolean {
  const { command, liveRuns, snapshots, authenticated } = readback;
  const entry = liveRuns.get(runId);
  const row = snapshots.find(snapshot => snapshot.day.valueOf() === entry?.partitionDay.valueOf())?.queueSurfaces.find(candidate => candidate.runId === runId);
  if (row === undefined || entry === undefined || row.workflowId !== command.target.workflowId || row.itemId !== entry.itemId
    || row.attempt !== entry.attempt || row.rowRevision.valueOf() < entry.rowRevision.valueOf()) return false;
  const prior = superseded.find(target => target.runId === runId);
  return prior === undefined ? originMatches(row, command) && createdRowMatches(row, readback, rootIds)
    : supersededRowMatches(row, prior, authenticated ? entry.rowRevision : undefined);
}
function rootsMatch(roots: readonly QueueSurfaceWire[], rootIds: ReadonlySet<string>, { runs, plan }: RunReadback): boolean {
  return roots.length > 0 && rootIds.size === roots.length && !roots.some(row => !runs.includes(row.runId))
    && (plan === undefined || roots.length === plan.planned.length);
}
function queueReadback(readback: RunReadback, reply: CommandResult) {
  const { command, plan, runs, liveRuns, snapshots, authenticated } = readback;
  const rows = snapshots.flatMap(snapshot => snapshot.queueSurfaces);
  const evidence = { reply, snapshots, liveRuns: [...liveRuns.values()] };
  const superseded = plan?.planned.flatMap(entry => entry.supersedeTargets ?? []) ?? [];
  const members = rows.filter(row => originMatches(row, command) && row.parent === null);
  const roots = authenticated ? members.filter(row => runs.includes(row.runId) && !superseded.some(target => target.runId === row.runId)) : members;
  const rootIds = new Set(roots.map(row => row.runId));
  if (!rootsMatch(roots, rootIds, readback)) return mismatch(evidence);
  if (authenticated && runs.length !== roots.length + superseded.length) return mismatch(evidence);
  if (!runs.every(runId => runRowMatches(runId, readback, rootIds, superseded)) || superseded.some(target => !runs.includes(target.runId))) return mismatch(evidence);
  const root = roots[0];
  const partitionDay = root === undefined ? undefined : liveRuns.get(root.runId)?.partitionDay;
  if (root === undefined || partitionDay === undefined) return mismatch(evidence);
  return { state: "matched" as const, evidence: { ...evidence, createdRuns: roots.map(row => row.runId) },
    opening: { runId: root.runId, partitionDay, count: roots.length }, roots, rows };
}

function successorMatches(row: QueueSurfaceWire, previous: QueueSurfaceWire | undefined, detail: Awaited<ReturnType<DashboardClient["runDetail"]>>): boolean {
  const { header } = detail;
  return row.parent === null && detail.runId === row.runId && header.runId === row.runId && header.parentRunId === undefined
    && header.workflowId === row.workflowId && header.attempt === row.attempt && header.traceId === row.traceId && detail.rowRevision >= row.rowRevision
    && previous !== undefined && previous.attempt < row.attempt && previous.itemId === row.itemId
    && previous.workflowId === row.workflowId && previous.dryRun === row.dryRun && TERMINAL_QUEUE_STATUSES.has(previous.status);
}
async function matchesSuccessors(client: DashboardClient, { roots, rows }: { roots: readonly QueueSurfaceWire[]; rows: readonly QueueSurfaceWire[] },
  command: StartCommand, signal: AbortSignal) {
  const session = roots[0]?.session;
  if (session?.state !== "present") return false;
  const members = rows.filter(row => originMatches(row, command) || (row.session.state === "present" && row.session.sessionId === session.sessionId));
  const byRun = new Map(members.map(row => [row.runId, row]));
  if (byRun.size !== members.length || members.some(row => !originMatches(row, command)
    || row.session.state !== "present" || row.session.sessionId !== session.sessionId)) return false;
  const rootIds = new Set(roots.map(row => row.runId));
  for (const row of members) {
    if (rootIds.has(row.runId)) continue;
    const detail = await client.runDetail(row.runId, signal);
    signal.throwIfAborted();
    if (!successorMatches(row, detail.header.retryOf === undefined ? undefined : byRun.get(detail.header.retryOf), detail)) return false;
  }
  return true;
}

export function verifyRunLaunchReadback(client: ReadbackClient, command: StartCommand, reply: CommandResult, plan?: LaunchVerificationPlan) {
  return readLaunchTargets(client, command, reply, { plan });
}
async function readLaunchTargets(client: ReadbackClient, command: StartCommand, reply: CommandResult,
  { plan, signal, authenticated = false }: { plan: LaunchVerificationPlan | undefined; signal?: AbortSignal; authenticated?: boolean }) {
  if (reply.state !== "applied" && reply.state !== "already-applied") return mismatch(reply);
  const targets = reply.affectedTargets;
  if (!startTargetMatches(command, targets)) return mismatch(reply);
  if (!planMatchesCommand(plan, command)) return mismatch(plan);
  const runs = targets.filter(target => target.family === "run").map(target => target.runId);
  if (runs.length === 0 || new Set(runs).size !== runs.length) return mismatch(reply);
  const liveRuns = new Map<string, LiveRun>();
  for (const runId of runs) {
    const found = await readLiveRun(client, runId, command, signal);
    if ("evidence" in found) return found;
    liveRuns.set(runId, found);
  }
  const days = new Set([...liveRuns.values()].map(entry => entry.partitionDay));
  const snapshots = await Promise.all([...days].map(day => signal === undefined ? client.dashboardDay(day) : client.dashboardDay(day, signal)));
  return queueReadback({ command, plan, runs, liveRuns, snapshots, authenticated }, reply);
}
async function checkRehireStart(client: DashboardClient, command: StartCommand,
  plan: LaunchVerificationPlan, signal: AbortSignal): Promise<RecoveredStart | undefined> {
  if (plan.dryRun || !planMatchesCommand(plan, command)) return undefined;
  const receipt = StartCommandResultWireSchema.parse(await client.startCommandResult(command, plan.dryRun, signal, plan.rehire?.session));
  signal.throwIfAborted();
  if (receipt.state !== "recorded" || receipt.commandFingerprint !== startCommandFingerprint(command)
    || receipt.dryRun !== plan.dryRun || receipt.result.commandId !== command.commandId) return undefined;
  const checked = await readLaunchTargets(client, command, receipt.result, { plan, signal, authenticated: true });
  return checked.state === "matched" && await matchesSuccessors(client, checked, command, signal) ? checked.opening : undefined;
}
export function rehireSessionMatches(plan: LaunchVerificationPlan, current: RunHistoryTarget | undefined): boolean {
  const retained = plan.rehire?.session;
  return retained?.profileId === current?.profileId && retained?.epoch === current?.epoch;
}
export async function checkRetainedRehire(command: StartCommand, client: DashboardClient, owner: () => DashboardCommandBinding | undefined,
  signal: AbortSignal): Promise<RecoveredStart | undefined> {
  signal.throwIfAborted();
  const binding = owner();
  if (binding === undefined || binding.scope.actorId !== command.requestedBy || binding.scope.client !== client
    || binding.scope.readOnlyReason !== undefined || !binding.executor.isCurrentAuthority(binding.scope)) return undefined;
  return readBoundRehire(command, client, { binding, owner }, signal);
}
async function readBoundRehire(command: StartCommand, client: DashboardClient,
  { binding, owner }: { binding: DashboardCommandBinding; owner: () => DashboardCommandBinding | undefined }, signal: AbortSignal) {
  const storage = window.sessionStorage;
  const current = () => canonicalJsonStringify(readLaunchRecovery(storage, command.requestedBy)) === canonicalJsonStringify(command);
  if (!current()) return undefined;
  const plan = readLaunchVerificationPlan(storage, command.requestedBy);
  if (plan === undefined || !rehireSessionMatches(plan, binding.authority.profileTarget)) return undefined;
  const opening = await checkRehireStart(client, command, plan, signal);
  signal.throwIfAborted();
  const latest = owner();
  if (latest === undefined || latest.scope !== binding.scope || !rehireSessionMatches(plan, latest.authority.profileTarget)
    || !binding.executor.isCurrentAuthority(binding.scope) || !current()
    || canonicalJsonStringify(readLaunchVerificationPlan(storage, command.requestedBy) ?? null) !== canonicalJsonStringify(plan)) return undefined;
  return opening;
}
