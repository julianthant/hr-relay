import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import type { DashboardCommandRequest } from "../../../rules/commands/commands.js";

type WorkerBrowserRequest = Extract<DashboardCommandRequest, { family: "worker-browser" }>;
type PlanRequest = Extract<WorkerBrowserRequest, { type: "plan-worker-count" }>;
type CardRequest = Exclude<WorkerBrowserRequest, { type: "plan-worker-count" | "check-parked-write" }>;
type Card = DashboardDayWire["workerCards"][number];
type PresentAuthority = Extract<DashboardDayWire["workerAuthority"], { state: "present" }>;

const lifetimeOf = (card: Card | undefined) => card?.controls?.basis.state === "present" ? card.controls.basis.value.lifetimeId : null;

function planApplied(day: DashboardDayWire, authority: PresentAuthority, request: PlanRequest): boolean {
  const pool = day.workerPools.find(entry => entry.workflowId === request.target.workflowId);
  return pool !== undefined && pool.version > request.target.expectedVersion && pool.desiredWorkers === request.payload.desiredWorkers
    && authority.members.filter(member => member.workflow === request.target.workflowId).length === request.payload.desiredWorkers;
}

function cardRequestApplied(request: CardRequest, authority: PresentAuthority, lifetimeId: ReturnType<typeof lifetimeOf>, directive: Card["directive"] | undefined): boolean {
  switch (request.type) {
    case "remove-worker": return !authority.members.some(member => member.workerId === request.target.workerId);
    case "spawn-worker": return lifetimeId !== null;
    case "retry-worker": case "stop-worker": return lifetimeId !== null && lifetimeId !== request.target.lifetimeId;
    case "pause-worker": return directive === "pause";
    case "resume-worker": return directive === "run";
    case "refresh-browser": case "reopen-browser": return lifetimeId === request.target.lifetimeId;
  }
}

function cardApplied(day: DashboardDayWire, authority: PresentAuthority, request: CardRequest, sampleStopWorkerId?: string): boolean {
  const workerId = request.type === "spawn-worker" ? request.payload.workerId : request.target.workerId;
  const card = day.workerCards.find(entry => entry.workerId === workerId);
  if (request.type === "stop-worker" && request.target.workerId === sampleStopWorkerId) {
    return card === undefined && !day.unavailableWorkerCards?.some(entry => entry.workerId === sampleStopWorkerId);
  }
  return cardRequestApplied(request, authority, lifetimeOf(card), card?.directive);
}

export function sessionCommandEffect(day: DashboardDayWire, request: DashboardCommandRequest, sampleStopWorkerId?: string): boolean {
  const authority = day.workerAuthority;
  if (request.family !== "worker-browser" || authority.state !== "present") return false;
  if (request.type === "plan-worker-count") return planApplied(day, authority, request);
  if (request.type === "check-parked-write") return false;
  return cardApplied(day, authority, request, sampleStopWorkerId);
}
