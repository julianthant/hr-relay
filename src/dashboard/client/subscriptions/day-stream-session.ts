import { z } from "zod";
import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import { DashboardStreamEnvelopeSchema, StreamRowSchema, type DashboardStreamEnvelope, type StreamRow } from "../../../models/dashboard/subscription.js";
import { DEFER_MONTH_COUNTS_QUERY, type MonthCountsState } from "./month-counts.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { DashboardClientError, protocolError } from "../errors.js";
import type { StreamHandle } from "../transport.js";
import type { DashboardDaySubscriptionDeps, SubscriptionState } from "./subscription.js";

export type StreamPhase =
  | { readonly phase: "waiting"; readonly shown: "connecting" | "reconnecting"; readonly resume: boolean; readonly cancel: () => void }
  | { readonly phase: "open"; readonly identity: number; readonly stream: StreamHandle }
  | { readonly phase: "greeted"; readonly identity: number; readonly stream: StreamHandle;
      readonly health: "pending" | "live" | "reconnecting" | "degraded" }
  | { readonly phase: "stopped" };

type Baseline = Readonly<{
  authority?: { generation: number; descriptorHash: string };
  held?: { snapshot: DashboardDayWire; cursorNumber: number; cursorId: string };
}>;

export interface DaySession {
  readonly deps: DashboardDaySubscriptionDeps;
  readonly day: string;
  readonly schedule: (delayMs: number, run: () => void) => () => void;
  readonly reconnectDelayMs: number;
  readonly published: Set<string>;
  readonly handle: (session: DaySession, envelope: DashboardStreamEnvelope) => void;
  phase: StreamPhase;
  baseline: Baseline;
  monthCountState: MonthCountsState;
  nextIdentity: number;
  run: string | undefined;
}

function scheduleTimer(delayMs: number, run: () => void): () => void {
  const handle = setTimeout(run, delayMs);
  return () => clearTimeout(handle);
}

export function runOf(value: string | undefined): string | undefined {
  const parsed = value === undefined ? undefined : RunIdSchema.safeParse(value);
  return parsed?.success === true ? parsed.data : undefined;
}

export function createDaySession(deps: DashboardDaySubscriptionDeps, handle: DaySession["handle"]): DaySession {
  return {
    deps,
    day: z.iso.date().parse(deps.day),
    schedule: deps.schedule ?? scheduleTimer,
    reconnectDelayMs: deps.reconnectDelayMs ?? 1000,
    published: new Set(),
    handle,
    phase: { phase: "waiting", shown: "connecting", resume: false, cancel: (): void => undefined },
    baseline: {},
    monthCountState: "ready",
    nextIdentity: 0,
    run: runOf(deps.run),
  };
}

function reconnectableStreamFailure(reason: unknown): boolean {
  return reason instanceof DashboardClientError
    && (reason.kind === "network" || reason.kind === "http" && reason.status === 503 && reason.retryable);
}

function streamFailure(reason: unknown): DashboardClientError {
  if (reason instanceof DashboardClientError) return reason;
  return new DashboardClientError({
    kind: "protocol",
    message: `the day stream ended in an unclassified stream rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    cause: reason,
  });
}

const RowsCarrierSchema = z.looseObject({ rows: z.array(z.unknown()) });
const IdentifiedPanelRowSchema = z.strictObject({ model: z.literal("run-panel"), key: RunIdSchema,
  value: z.looseObject({ state: z.enum(["available", "refused"]) }) });

function isolateInvalidPanels(raw: unknown): unknown {
  const carrier = RowsCarrierSchema.safeParse(raw);
  if (!carrier.success) return raw;
  const rows = carrier.data.rows.map((row): unknown => {
    if (StreamRowSchema.safeParse(row).success) return row;
    const identified = IdentifiedPanelRowSchema.safeParse(row);
    if (!identified.success) return row;
    const refused: StreamRow = StreamRowSchema.parse({ model: "run-panel", key: identified.data.key, value: { state: "refused",
      error: { state: "error", code: "LOGS_IDENTITY_REFUSED", message: "run panel failed validation", retryable: false } } });
    return refused;
  });
  return { ...carrier.data, rows };
}

function streamLive(previous: StreamPhase, next: StreamPhase): boolean {
  return (next.phase === "open" || next.phase === "greeted") && (previous.phase === "open" || previous.phase === "greeted")
    && next.stream === previous.stream;
}

export function enter(session: DaySession, next: StreamPhase, shown?: SubscriptionState): void {
  if (session.phase.phase === "stopped") return;
  const previous = session.phase;
  session.phase = next;
  if (previous.phase === "waiting" && (next.phase !== "waiting" || next.cancel !== previous.cancel)) previous.cancel();
  if ((previous.phase === "open" || previous.phase === "greeted") && !streamLive(previous, next)) previous.stream.close();
  if (shown !== undefined && session.phase === next) session.deps.onState(shown);
}

export function stop(session: DaySession, error?: DashboardClientError): void {
  enter(session, { phase: "stopped" }, error === undefined ? { state: "stopped" } : { state: "stopped", error });
}

function currentStream(session: DaySession, identity: number, stream: StreamHandle): boolean {
  const { phase } = session;
  return (phase.phase === "open" || phase.phase === "greeted")
    && phase.identity === identity
    && phase.stream === stream;
}

export function clearHeld(session: DaySession): void {
  session.deps.rows?.reset();
  session.baseline = session.baseline.authority === undefined ? {} : { authority: session.baseline.authority };
}

export function enterWaiting(session: DaySession, shown: "connecting" | "reconnecting", resume: boolean): void {
  if (session.phase.phase === "stopped") return;
  let cancel: () => void = () => undefined;
  enter(session, { phase: "waiting", shown, resume, cancel }, { state: shown });
  if (session.phase.phase !== "waiting") return;
  const delay = shown === "connecting" ? 0 : session.reconnectDelayMs;
  cancel = session.schedule(delay, () => {
    if (session.phase.phase !== "waiting" || session.phase.cancel !== cancel) return;
    openStream(session, resume);
  });
  if (session.phase.phase !== "waiting") return;
  enter(session, { phase: "waiting", shown, resume, cancel });
}

function receive(session: DaySession, data: string): void {
  let envelope: DashboardStreamEnvelope;
  try {
    envelope = DashboardStreamEnvelopeSchema.parse(isolateInvalidPanels(JSON.parse(data)));
  } catch (error) {
    stop(session, protocolError(`malformed stream envelope: ${error instanceof Error ? error.message : String(error)}`));
    return;
  }
  try {
    session.handle(session, envelope);
  } catch (error) {
    stop(session, error instanceof DashboardClientError
      ? error
      : protocolError(error instanceof Error ? error.message : String(error)));
  }
}

function streamPath(session: DaySession): string {
  const { day, run } = session;
  return `/events/v1?topics=dashboard-day:${day}${run === undefined ? "" : `,run:${run}`}${DEFER_MONTH_COUNTS_QUERY}`;
}

function settleStream(session: DaySession, identity: number, stream: StreamHandle): void {
  stream.done.then(
    () => {
      if (!currentStream(session, identity, stream)) return;
      enterWaiting(session, "reconnecting", true);
    },
    (reason: unknown) => {
      if (!currentStream(session, identity, stream)) return;
      if (reconnectableStreamFailure(reason)) {
        enterWaiting(session, "reconnecting", true);
        return;
      }
      stop(session, streamFailure(reason));
    },
  );
}

export function openStream(session: DaySession, resume: boolean): void {
  if (session.phase.phase === "stopped") return;
  const lastEventId = resume ? session.baseline.held?.cursorId : undefined;
  const generation = session.baseline.authority?.generation;
  const lastProjectionGeneration = lastEventId === undefined || generation === undefined ? undefined : generation;
  const identity = ++session.nextIdentity;
  session.deps.rows?.reopened();
  const stream = session.deps.transport.openStream(streamPath(session), {
    ...(lastEventId === undefined ? {} : { lastEventId }),
    ...(lastProjectionGeneration === undefined ? {} : { lastProjectionGeneration }),
    onMessage: (message) => {
      if (!currentStream(session, identity, stream)) return;
      receive(session, message.data);
    },
  });
  enter(session, { phase: "open", identity, stream });
  settleStream(session, identity, stream);
}
