import { elapsedSecondsBetween } from "../shared/status/format.js";
import { stepInterruptLabel } from "../shared/status/status-model.js";
import type { QueueSurfaceWire } from "../shell/shell-model.js";
import { buildSessionPoolGroups, type SessionPoolGroup } from "./session-pool-model.js";
import type { WorkerCardWire, WorkerPoolWire, WorkerState } from "./worker-wire.js";

export const WORKER_TONE: Record<WorkerState, { dot: string; label: string; text: string }> = {
  running: { dot: "bg-[var(--ds-success-fg)]", label: "Running", text: "text-[color:var(--ds-success-fg)]" },
  starting: {
    dot: "bg-[var(--ds-status-waiting-fg)] animate-pulse motion-reduce:animate-none",
    label: "Starting",
    text: "text-[color:var(--ds-status-waiting-fg)]",
  },
  paused: { dot: "bg-[var(--ds-fg-faint)]", label: "Paused", text: "text-[color:var(--ds-fg-muted)]" },
  idle: { dot: "bg-[var(--ds-fg-faint)]", label: "Idle", text: "text-[color:var(--ds-fg-muted)]" },
  waiting: { dot: "bg-[var(--ds-status-waiting-fg)]", label: "Waiting", text: "text-[color:var(--ds-status-waiting-fg)]" },
  failed: { dot: "bg-[var(--ds-danger)]", label: "Failed", text: "text-[color:var(--ds-danger)]" },
};

export type WorkerSessionMembership =
  | Readonly<{ state: "unassigned"; reason: string }>
  | Readonly<{
    state: "present";
    sessionId: Extract<QueueSurfaceWire["session"], { readonly state: "present" }>["sessionId"];
    row: QueueSurfaceWire;
  }>
  | Readonly<{ state: "absent"; reason: string }>
  | Readonly<{ state: "not-served"; runId: Extract<WorkerCardWire["currentRun"], { readonly state: "present" }>["runId"] }>;

export type WorkerBrowserSlot =
  | Readonly<{ state: "open"; browser: WorkerCardWire["browsers"][number] }>
  | Readonly<{ state: "closed"; system: WorkerCardWire["browsers"][number]["system"] }>
  | Readonly<{ state: "required"; system: WorkerCardWire["browsers"][number]["system"] }>;

export function workerBrowserView(card: WorkerCardWire): Readonly<{
  slots: readonly WorkerBrowserSlot[];
  unavailableReason?: string;
}> {
  if (card.state === "failed") {
    const systems = card.lastBrowsers?.length ? card.lastBrowsers.map(browser => browser.system) : card.browserRequirements?.state === "present" ? card.browserRequirements.systems : [];
    return { slots: [...new Set(systems)].map(system => ({ state: "closed" as const, system })) };
  }
  const open = [...card.browsers];
  const requirements = card.browserRequirements;
  if (requirements === undefined) {
    return {
      slots: open.map((browser) => ({ state: "open" as const, browser })),
      unavailableReason: "Browser requirements were not served by this dashboard snapshot",
    };
  }
  if (requirements.state === "unavailable") {
    return {
      slots: open.map((browser) => ({ state: "open" as const, browser })),
      unavailableReason: requirements.reason,
    };
  }

  const consumed = new Set<number>();
  const slots: WorkerBrowserSlot[] = requirements.systems.map((system) => {
    const index = open.findIndex((browser, candidate) => !consumed.has(candidate) && browser.system === system);
    if (index === -1) return { state: card.closedBrowserSystems?.includes(system) ? "closed" : "required", system };
    consumed.add(index);
    const browser = open[index];
    if (browser === undefined) throw new Error(`browser requirement ${system} resolved to a missing observed session`);
    return { state: "open", browser };
  });
  open.forEach((browser, index) => {
    if (!consumed.has(index)) slots.push({ state: "open", browser });
  });
  return { slots };
}

export function sessionMembershipForWorker(
  worker: WorkerCardWire,
  queueSurfaces: readonly QueueSurfaceWire[],
): WorkerSessionMembership {
  const currentRun = worker.currentRun;
  if (currentRun.state === "absent") {
    return { state: "unassigned", reason: currentRun.reason };
  }
  const row = queueSurfaces.find((surface) => String(surface.runId) === String(currentRun.runId));
  if (row === undefined) return { state: "not-served", runId: currentRun.runId };
  return row.session.state === "present"
    ? { state: "present", sessionId: row.session.sessionId, row }
    : { state: "absent", reason: row.session.reason };
}

export function buildSessionPanelView(
  queueSurfaces: readonly QueueSurfaceWire[],
  workerCards: readonly WorkerCardWire[],
  workerPools: readonly WorkerPoolWire[],
): Readonly<{
  workers: readonly Readonly<{ card: WorkerCardWire; membership: WorkerSessionMembership }>[];
  poolGroups: readonly SessionPoolGroup[];
}> {
  return {
    workers: workerCards.map((card) => ({ card, membership: sessionMembershipForWorker(card, queueSurfaces) })),
    poolGroups: buildSessionPoolGroups(workerCards, workerPools),
  };
}

export function workerDirectiveNote(card: WorkerCardWire): string | undefined {
  if (card.state === "failed") return undefined;
  return stepInterruptLabel(card.interrupt);
}

export function canStopWorker(card: WorkerCardWire): boolean {
  return card.state !== "failed" && card.directive !== "stop";
}

export function workerElapsedSeconds(card: WorkerCardWire, nowIso: string): number {
  return elapsedSecondsBetween(card.startedAt, card.endedAt ?? (card.state === "failed" ? card.startedAt : nowIso));
}
