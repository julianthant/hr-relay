import type { ApplicationLifecycle } from "../../models/dashboard/application-lifecycle.js";
import { isClaimedRunState, type RunPause, type RunState } from "../../models/run/record.js";

export type PendingInterrupt = "none" | "pause-requested" | "paused" | "stop-requested";

export type RunInterruptFacts = Readonly<{
  lifecycle: Readonly<{ state: RunState }>;
  pause?: Readonly<{ state: RunPause["state"] }>;
  cancelRequested?: true;
}>;

export function pendingInterruptOf(run: RunInterruptFacts): PendingInterrupt {
  if (run.lifecycle.state === "terminal") return "none";
  if (run.cancelRequested === true) return "stop-requested";
  if (run.pause?.state === "requested") return "pause-requested";
  return run.pause?.state === "paused" ? "paused" : "none";
}

export type InterruptEvent =
  | Readonly<{ kind: "pause" | "resume" | "stop" | "acknowledge-pause" }>
  | Readonly<{ kind: "lifecycle"; to: RunState }>;

export type InterruptRefusal = "settled" | "write-parked" | "stop-pending" | "not-paused" | "not-pause-requested" | "no-worker" | "pause-pending";

export type InterruptTransition =
  | Readonly<{ state: "applied"; interrupt: PendingInterrupt }>
  | Readonly<{ state: "refused"; reason: InterruptRefusal }>;

const applied = (interrupt: PendingInterrupt): InterruptTransition => ({ state: "applied", interrupt });
const refused = (reason: InterruptRefusal): InterruptTransition => ({ state: "refused", reason });

function lifecycleInterrupt(from: RunState, to: RunState, claimed: boolean, pending: PendingInterrupt) {
  if (to === "terminal") return applied("none");
  if (to === "claimed" && !claimed && (pending === "pause-requested" || pending === "paused")) return refused("pause-pending");
  const released = claimed && (to === "queued" || to === "parked-gate") || from === "parked-write" && to === "queued";
  return applied(released && pending === "pause-requested" ? "paused" : pending);
}

function pauseInterrupt(kind: "pause" | "resume" | "acknowledge-pause", pending: PendingInterrupt, claimed: boolean) {
  switch (kind) {
    case "pause": return applied(pending !== "none" ? pending : claimed ? "pause-requested" : "paused");
    case "resume": return pending === "paused" || pending === "pause-requested" ? applied("none") : refused("not-paused");
    case "acknowledge-pause":
      if (pending === "none" && claimed) return applied("none");
      if (pending !== "pause-requested") return refused("not-pause-requested");
      return claimed ? applied("paused") : refused("no-worker");
  }
}

export function interruptTransition(run: RunInterruptFacts, event: InterruptEvent): InterruptTransition {
  const from = run.lifecycle.state;
  const pending = pendingInterruptOf(run);
  const claimed = isClaimedRunState(from);
  if (event.kind === "lifecycle") return lifecycleInterrupt(from, event.to, claimed, pending);
  if (from === "terminal") return refused("settled");
  if (from === "parked-write") return refused("write-parked");
  if (event.kind === "stop") {
    return claimed || from === "queued" || pending === "stop-requested" ? applied("stop-requested") : refused("no-worker");
  }
  if (pending === "stop-requested") return refused("stop-pending");
  return pauseInterrupt(event.kind, pending, claimed);
}

export function applicationPauseOf(runs: readonly RunInterruptFacts[]): ApplicationLifecycle["pause"] {
  const pausable = runs.filter(run => interruptTransition(run, { kind: "pause" }).state === "applied").map(pendingInterruptOf);
  if (pausable.length === 0 || pausable.includes("none")) return "running";
  return pausable.includes("pause-requested") ? "pause-pending" : "paused";
}

export function applicationStateOf(input: Readonly<{ quitting: boolean; admission: "open" | "draining" }>): ApplicationLifecycle["state"] {
  if (input.quitting) return "quitting";
  return input.admission === "open" ? "ready" : "pausing";
}
