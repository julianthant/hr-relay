import { QUEUE_NOT_STARTING_NO_WORKER, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { WorkerSlotRecord } from "../../../../models/run/worker-slot.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";

type StartupAuthority = Pick<QueueProjectionReadDeps["authority"], "listWorkerSlots" | "workerMembers" | "workerStartupPending">;

function missingLiveWorker(
  authority: Pick<StartupAuthority, "workerStartupPending">, workflowId: string,
  active: readonly WorkerSlotRecord[], viewOf: (workerId: string) => WorkerMemberView | undefined,
): QueueSurfaceWire["notStarting"] {
  if (authority.workerStartupPending?.(workflowId) === true) return undefined;
  for (const slot of active) {
    const exit = viewOf(slot.workerId)?.exit;
    if (exit?.outcome === "setup-refused" && exit.settlement === "settled") {
      return { code: exit.failureCode, summary: operatorFailureSentence(exit.failureCode) };
    }
  }
  const exited = active.some(slot => viewOf(slot.workerId)?.state === "exited");
  return exited ? QUEUE_NOT_STARTING_NO_WORKER : undefined;
}

export function notStarting(authority: StartupAuthority, workflowId: string, status: QueueSurfaceWire["status"]): QueueSurfaceWire["notStarting"] {
  if (status !== "queued") return undefined;
  const slots = authority.listWorkerSlots?.();
  const views = authority.workerMembers?.();
  if (slots === undefined || views === undefined) return undefined;
  const active = slots.filter(slot => slot.workflow === workflowId && slot.retiredAt === null);
  const viewOf = (workerId: string) => views.find(view => view.member.workerId === workerId);
  const live = active.filter(slot => {
    const view = viewOf(slot.workerId);
    return view !== undefined && view.state !== "exited";
  });
  if (live.length === 0) return missingLiveWorker(authority, workflowId, active, viewOf);
  const ordered = [...live].sort((left, right) => left.workerId < right.workerId ? -1 : left.workerId > right.workerId ? 1 : 0);
  const refusals = ordered.flatMap(slot => {
    const refusal = viewOf(slot.workerId)?.activity?.refusal;
    return refusal === undefined ? [] : [refusal];
  });
  if (refusals.length !== ordered.length) return undefined;
  const refusal = refusals[0];
  if (refusal === undefined) return undefined;
  return { code: refusal.code, summary: refusal.summary ?? operatorFailureSentence(refusal.code) };
}
