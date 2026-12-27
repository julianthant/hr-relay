import { toastSentence } from "../../ds/primitives/toast-model.js";
import type { RunWorkerStartupFailure } from "../../../rules/commands/commands.js";
import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import { WORKER_STOP_REASON_LABEL } from "../../surfaces/sessions/worker-stop-reason-label.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";

const QUEUEING = new Set(["resume", "retry"]);

export interface WorkerStartupToast {
  readonly tone: "warning";
  readonly title: string;
  readonly name?: string;
}

type StartupRequest = {
  readonly family: string;
  readonly type: string;
  readonly targets?: readonly unknown[];
};

type StartupReply = {
  readonly state?: string;
  readonly outcome?: string;
  readonly workerStartup?: RunWorkerStartupFailure;
  readonly results?: readonly {
    readonly outcome: string;
    readonly workerStartup?: RunWorkerStartupFailure;
  }[];
};

function queuedWorkerTitle(state: "refused" | "unknown", count?: number): string {
  const subject = count === undefined ? "Run" : `${String(count)} ${count === 1 ? "run" : "runs"}`;
  return state === "refused" ? `${subject} queued, but no worker is available` : `${subject} queued; worker not confirmed yet`;
}

function workerStartupToast(startup: RunWorkerStartupFailure): WorkerStartupToast {
  return { tone: "warning", title: queuedWorkerTitle(startup.state) };
}

function bulkWorkerStartupToast(results: NonNullable<StartupReply["results"]>): WorkerStartupToast | undefined {
  const missing = results.flatMap(result => result.outcome === "applied" && result.workerStartup !== undefined ? [result.workerStartup] : []);
  if (missing.length === 0) return undefined;
  const state = missing.some(startup => startup.state === "unknown") ? "unknown" : "refused";
  return { tone: "warning", title: queuedWorkerTitle(state, missing.length) };
}

export function appliedWorkerStartupToast(request: StartupRequest, reply: StartupReply | undefined): WorkerStartupToast | undefined {
  if (reply === undefined) return undefined;
  if (request.targets !== undefined) {
    if (!QUEUEING.has(request.type) || reply.results === undefined) return undefined;
    return bulkWorkerStartupToast(reply.results);
  }
  if (request.family !== "run" || !QUEUEING.has(request.type)) return undefined;
  if ((reply.state !== "applied" && reply.state !== "already-applied") || reply.workerStartup === undefined) return undefined;
  return workerStartupToast(reply.workerStartup);
}

export function unconfirmedBulkWorkerToast(request: StartupRequest, reply: StartupReply | undefined, parentConfirmed: boolean): WorkerStartupToast | undefined {
  if (parentConfirmed || request.targets === undefined) return undefined;
  return appliedWorkerStartupToast(request, reply);
}

export function stoppedWorkerToasts(day: DashboardDayWire, workflowLabel: (workflowId: string) => string): WorkerStartupToast[] {
  const waiting = day.queueSurfaces.filter(row => row.status === "queued" && row.pause === undefined && row.parent === null);
  const warnings = [...new Set(waiting.map(row => row.workflowId))].flatMap(workflowId => {
    const workers = day.workerCards.filter(card => card.workflowId === workflowId);
    const stopped = workers.some(card => card.state !== "failed") ? undefined : workers[0]?.stopReason;
    const none = workers.length === 0 && day.workerAuthority.state === "present" && !day.workerAuthority.members.some(member => member.workflow === workflowId);
    const runs = waiting.filter(row => row.workflowId === workflowId && (!none || row.surfaceKind !== "preview")).length;
    if (runs === 0 || (stopped === undefined && !none)) return [];
    const refusal = workers.find(card => card.stopReason === "setup-refused")?.failureCode;
    const name = workflowLabel(workflowId);
    if (stopped !== undefined && refusal !== undefined) {
      return [{ tone: "warning" as const, name, title: toastSentence(operatorFailureSentence(refusal), `${name} worker could not finish setup`) }];
    }
    return [{ tone: "warning" as const, name, title: stopped === undefined ? `${name} has no worker, open Sessions`
      : `${name} worker ${WORKER_STOP_REASON_LABEL[stopped]}, open Sessions` }];
  });
  return [...new Map(warnings.map(warning => [warning.title, warning])).values()];
}
