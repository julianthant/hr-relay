import { withViewFallback } from "../../../storage/sqlite/read-model/model-publication.js";
import { WorkerCardUnavailableReasonSchema, type DashboardDayWire, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { workerPoolMember, type WorkerSlotRecord } from "../../../../models/run/worker-slot.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { assertRunStateTimelineCompatible } from "../../queries/run-timeline-compatibility.js";
import { lastRunOf, workerCardOf, type WorkerCardWire } from "../worker-cards.js";
import type { QueueRowRead } from "./projection-row-reads.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";

type WorkerAuthority = Pick<QueueProjectionReadDeps["authority"], "heldDuoLeases" | "listCheckpoints" | "listGateResults"
  | "listSampleWorkerSlots" | "listWorkerSlots" | "runStateFacts" | "workerMembers" | "workerStartupPending" | "writeInFlight">;
type Descriptors = QueueProjectionReadDeps["descriptors"];
type ReadRun = QueueProjectionReadDeps["reader"]["read"];
type WorkerLastRun = NonNullable<WorkerCardWire["lastRun"]>;
type WorkerTimeline = NonNullable<WorkerCardWire["timeline"]>;

type WorkerCardInput = Readonly<{
  authority: WorkerAuthority;
  descriptors: Descriptors;
  context: QueueRowRead;
  surfaces: readonly QueueSurfaceWire[];
  readRun: ReadRun;
}>;

type WorkerCards = Pick<DashboardDayWire, "workerAuthority" | "workerCards"> & {
  unavailableWorkerCards: NonNullable<DashboardDayWire["unavailableWorkerCards"]>;
  sharedRuns: ReadonlySet<string>;
  observedWorkers: ReadonlySet<string>;
};

function taskIdOf(descriptors: Descriptors, run: RunRecord, nodeId: string, spanPath: string): string | undefined {
  const descriptor = descriptors.resolve(run.envelope.workflow);
  if (descriptor === undefined || descriptor.version !== run.envelope.descriptorVersion) return undefined;
  const node = descriptorRuntimeNodes(descriptor).find(candidate => String(candidate.id) === nodeId);
  if (node?.kind === "task") return String(node.uses.id);
  if (node?.kind !== "transaction") return undefined;
  const completion = node.commit.uses.writeSafety.completion;
  const contract = { probe: node.commit.uses.writeSafety.idempotency.probe, prepare: node.prepare.uses, commit: node.commit.uses,
    verify: completion.kind === "receipt" ? undefined : completion.verify }[spanPath.split("/")[2]?.split("#")[0] ?? ""];
  return contract === undefined ? undefined : "id" in contract ? String(contract.id) : String(contract.taskId);
}

function workerLastRun(input: WorkerCardInput, claim: ReturnType<WorkerAuthority["runStateFacts"]["lastClaim"]>): WorkerLastRun {
  const read = claim === undefined ? undefined : input.readRun(claim.runId);
  const run = read?.state === "present" && read.disposition === "live" ? read.run : undefined;
  return lastRunOf({ claim: claim === undefined ? undefined : { runId: claim.runId, attempt: claim.attempt }, run,
    steps: run === undefined ? [] : input.context.presentation(run).steps,
    taskIdOf: (nodeId, spanPath) => run === undefined ? undefined : taskIdOf(input.descriptors, run, nodeId, spanPath) });
}

function workerTimeline(input: WorkerCardInput, runId: string): WorkerTimeline {
  const { authority, descriptors, context, surfaces, readRun } = input;
  const read = readRun(runId);
  if (read.state !== "present" || read.disposition !== "live") return { state: "unavailable", reason: "run-unavailable" };
  const descriptor = descriptors.resolve(read.run.envelope.workflow);
  if (descriptor !== undefined && (descriptor.version !== read.run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== read.run.envelope.contractFingerprint)) {
    const incompatible = withViewFallback<WorkerTimeline | undefined>(() => {
      assertRunStateTimelineCompatible(read.run, descriptor.timeline, authority, context.presentation(read.run).steps);
      return undefined;
    }, error => {
      if (error instanceof LogIdentityRefusedError) return { state: "unavailable", reason: "timeline-incompatible" };
      throw error;
    });
    if (incompatible !== undefined) return incompatible;
  }
  const surface = surfaces.find(candidate => candidate.runId === runId);
  if (surface === undefined) return { state: "unavailable", reason: "run-not-in-day" };
  return surface.pipeline.length === 0 ? { state: "unavailable", reason: "no-steps-recorded" } : { state: "present" };
}

function showLastRun(runId: string | undefined, view: WorkerMemberView | undefined): boolean {
  return runId === undefined && (view === undefined || view.state === "exited"
    || view.state === "running" && (view.activity === undefined || view.activity.state === "idle"));
}

function timelineFields(input: WorkerCardInput, runId: string | undefined, lastRun: WorkerLastRun | undefined) {
  if (runId !== undefined) return { timeline: workerTimeline(input, runId) };
  return lastRun?.state === "unavailable" && lastRun.reason === "run-unavailable"
    ? { timeline: { state: "unavailable" as const, reason: "run-unavailable" as const } }
    : {};
}

type MemberCardInput = Readonly<{
  slot: WorkerSlotRecord;
  views: readonly WorkerMemberView[];
  sample: boolean;
  observedWorkers: Set<string>;
}>;

function workerActivityEvidence(input: WorkerCardInput, slot: WorkerSlotRecord, view: WorkerMemberView | undefined, observedWorkers: Set<string>) {
  const { authority, context, readRun } = input;
  const runId = view?.activity?.runId;
  const showLast = showLastRun(runId, view);
  const claim = showLast ? authority.runStateFacts.lastClaim(slot.workerId) : undefined;
  if (showLast) observedWorkers.add(slot.workerId);
  const lastRun = showLast ? workerLastRun(input, claim) : undefined;
  const timelineRunId = runId ?? (lastRun?.state === "present" ? lastRun.runId : undefined);
  const workerRun = timelineRunId === undefined ? undefined : readRun(timelineRunId);
  const foldRevision = workerRun?.state === "present" ? context.presentation(workerRun.run).revision : 0;
  return { lastRun, timelineRunId, foldRevision };
}

function projectWorkerCard(input: WorkerCardInput, { slot, views, sample, observedWorkers }: MemberCardInput): WorkerCardWire {
  const { authority, readRun } = input;
  const view = views.find(candidate => candidate.member.workerId === slot.workerId);
  const { lastRun, timelineRunId, foldRevision } = workerActivityEvidence(input, slot, view, observedWorkers);
  return workerCardOf({ slot, view, foldRevision,
    startupPending: !sample && authority.workerStartupPending?.(slot.workflow) === true,
    ...(sample ? { sample: true } : {}),
    duoSystems: authority.heldDuoLeases?.(slot.workerId).map(lease => lease.system),
    writeInFlight: runId => authority.writeInFlight?.(runId) === true,
    ...(lastRun === undefined ? {} : { lastRun }),
    ...timelineFields(input, timelineRunId, lastRun),
    resolveRun: runId => {
      const read = readRun(runId);
      return read.state === "present" && read.disposition === "live" ? read.run : undefined;
    } });
}

function appendCard(input: WorkerCardInput, card: MemberCardInput,
  workerCards: WorkerCards["workerCards"], unavailable: WorkerCards["unavailableWorkerCards"]): void {
  withViewFallback(() => {
    workerCards.push(projectWorkerCard(input, card));
  }, error => {
    if (card.sample) throw error;
    const reason = WorkerCardUnavailableReasonSchema.safeParse(error instanceof Error ? error.message : undefined);
    unavailable.push({ member: workerPoolMember(card.slot), workerId: card.slot.workerId,
      availability: { state: "unavailable", reason: reason.success ? reason.data : "worker-card-unavailable" } });
  });
}

function workerAuthorityView(members: readonly WorkerSlotRecord[] | undefined, views: readonly WorkerMemberView[] | undefined): WorkerCards["workerAuthority"] {
  return members !== undefined && views !== undefined ? { state: "present", members: [...members] }
    : { state: "unavailable", members: [...(members ?? [])], reason: "Worker membership is unavailable." };
}

export function projectQueueWorkerCards(input: WorkerCardInput): WorkerCards {
  const { authority, descriptors } = input;
  const sharedRuns = new Set<string>();
  const observedWorkers = new Set<string>();
  const readRun: ReadRun = id => {
    sharedRuns.add(id);
    return input.readRun(id);
  };
  const trackedRead = { ...input, readRun };
  const workerCards: WorkerCards["workerCards"] = [];
  const unavailableWorkerCards: WorkerCards["unavailableWorkerCards"] = [];
  let members: readonly WorkerSlotRecord[] | undefined;
  const workerAuthority = withViewFallback<WorkerCards["workerAuthority"]>(() => {
    members = authority.listWorkerSlots?.().filter(member => member.retiredAt === null && descriptors.resolve(member.workflow) !== undefined);
    const views = authority.workerMembers?.();
    const snapshot = workerAuthorityView(members, views);
    const samples = new Set(authority.listSampleWorkerSlots?.() ?? []);
    for (const slot of [...members ?? [], ...samples]) {
      if (views === undefined) continue;
      appendCard(trackedRead, { slot, views, sample: samples.has(slot), observedWorkers }, workerCards, unavailableWorkerCards);
    }
    return snapshot;
  }, error => ({ state: "unavailable", members: [...(members ?? [])],
    reason: error instanceof Error ? error.message : "Worker authority could not be verified." }));
  return { workerAuthority, workerCards, unavailableWorkerCards, sharedRuns, observedWorkers };
}
