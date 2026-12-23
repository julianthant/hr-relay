import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import type { NotificationArrival } from "../../../models/dashboard/subscription.js";
import type { MonthCountsState } from "./month-counts.js";
import type { RowStoreWriter } from "./row-store.js";
import type { DashboardClientError } from "../errors.js";
import type { DashboardTransport } from "../transport.js";
import { createDaySession, enter, openStream, runOf, stop, type DaySession } from "./day-stream-session.js";
import { handleEnvelope } from "./day-stream-envelopes.js";

export type SubscriptionState =
  | { readonly state: "connecting" }
  | { readonly state: "live" }
  | { readonly state: "reconnecting" }
  | { readonly state: "degraded" }
  | { readonly state: "stopped"; readonly error?: DashboardClientError };

export interface DashboardDaySubscriptionDeps {
  readonly transport: DashboardTransport;
  readonly day: string;
  readonly onDay: (day: DashboardDayWire, cursor?: string, monthCounts?: MonthCountsState) => void;
  readonly onState: (state: SubscriptionState) => void;
  readonly run?: string;
  readonly rows?: RowStoreWriter;
  readonly publications?: Readonly<{ actorId: string; onPublication: (arrival: NotificationArrival) => void }>;
  readonly schedule?: (delayMs: number, run: () => void) => () => void;
  readonly reconnectDelayMs?: number;
}

export interface DashboardDaySubscription {
  select(run: string | undefined): void;
  close(): void;
}

function selectRun(session: DaySession, value: string | undefined): void {
  const next = runOf(value);
  if (next === session.run || session.phase.phase === "stopped") return;
  session.run = next;
  session.deps.rows?.open(next);
  if (session.phase.phase !== "waiting") openStream(session, true);
}

function rereadRun(session: DaySession): boolean {
  if (session.phase.phase === "stopped") return false;
  if (session.phase.phase !== "waiting") openStream(session, true);
  return true;
}

export function subscribeDashboardDay(deps: DashboardDaySubscriptionDeps): DashboardDaySubscription {
  const session = createDaySession(deps, handleEnvelope);
  deps.rows?.open(session.run);
  deps.rows?.rereadWith(() => rereadRun(session));
  enter(session, session.phase, { state: "connecting" });
  openStream(session, false);
  return Object.freeze({
    select: (value: string | undefined): void => selectRun(session, value),
    close: (): void => stop(session),
  });
}
