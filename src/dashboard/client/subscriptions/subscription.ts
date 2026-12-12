import { z } from "zod";
import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import {
  DashboardStreamEnvelopeSchema,
  StreamRowSchema,
  type DashboardStreamEnvelope,
  type NotificationArrival,
  type StreamRow,
} from "../../../models/dashboard/subscription.js";
import { applyMonthCountResult, DEFER_MONTH_COUNTS_QUERY, snapshotMonthCounts, type MonthCountsState } from "./month-counts.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { applyDashboardDayPatch } from "../queries/day-state.js";
import type { RowStoreWriter } from "./row-store.js";
import { DashboardClientError, protocolError } from "../errors.js";
import type { DashboardTransport, StreamHandle } from "../transport.js";

export type SubscriptionState =
  | { readonly state: "connecting" }
  | { readonly state: "live" }
  | { readonly state: "reconnecting" }
  | { readonly state: "degraded" }
  | { readonly state: "stopped"; readonly error?: DashboardClientError };

type StreamPhase =
  | { readonly phase: "waiting"; readonly shown: "connecting" | "reconnecting"; readonly resume: boolean; readonly cancel: () => void }
  | { readonly phase: "open"; readonly identity: number; readonly stream: StreamHandle }
  | { readonly phase: "greeted"; readonly identity: number; readonly stream: StreamHandle;
      readonly health: "pending" | "live" | "reconnecting" | "degraded" }
  | { readonly phase: "stopped" };

type Baseline = Readonly<{
  authority?: { generation: number; descriptorHash: string };
  held?: { snapshot: DashboardDayWire; cursorNumber: number; cursorId: string };
}>;

type EnvelopeOf<Type extends DashboardStreamEnvelope["type"]> = Extract<DashboardStreamEnvelope, { type: Type }>;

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

const CURSOR_PATTERN = /^pc:([1-9]\d*)$/;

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

export function subscribeDashboardDay(deps: DashboardDaySubscriptionDeps): DashboardDaySubscription {
  const day = z.iso.date().parse(deps.day);
  const schedule = deps.schedule
    ?? ((delayMs: number, run: () => void): (() => void) => {
      const handle = setTimeout(run, delayMs);
      return () => clearTimeout(handle);
    });
  const reconnectDelayMs = deps.reconnectDelayMs ?? 1000;

  const initialCancel = (): void => undefined;
  let phase: StreamPhase = { phase: "waiting", shown: "connecting", resume: false, cancel: initialCancel };
  let baseline: Baseline = {};
  let monthCounts: MonthCountsState = "ready";
  let nextIdentity = 0;
  const published = new Set<string>();
  const runOf = (value: string | undefined): string | undefined => {
    const parsed = value === undefined ? undefined : RunIdSchema.safeParse(value);
    return parsed?.success === true ? parsed.data : undefined;
  };
  let run = runOf(deps.run);
  deps.rows?.open(run);

  function enter(next: StreamPhase, shown?: SubscriptionState): void {
    if (phase.phase === "stopped") return;
    const previous = phase;
    phase = next;
    if (previous.phase === "waiting" && (next.phase !== "waiting" || next.cancel !== previous.cancel)) previous.cancel();
    if ((previous.phase === "open" || previous.phase === "greeted")
        && (next.phase !== "open" && next.phase !== "greeted" || next.stream !== previous.stream)) {
      previous.stream.close();
    }
    if (shown !== undefined && phase === next) deps.onState(shown);
  }

  function stop(error?: DashboardClientError): void {
    enter({ phase: "stopped" }, error === undefined ? { state: "stopped" } : { state: "stopped", error });
  }

  function currentStream(identity: number, stream: StreamHandle): boolean {
    return (phase.phase === "open" || phase.phase === "greeted")
      && phase.identity === identity
      && phase.stream === stream;
  }

  function clearHeld(): void {
    deps.rows?.reset();
    baseline = baseline.authority === undefined ? {} : { authority: baseline.authority };
  }

  function enterWaiting(shown: "connecting" | "reconnecting", resume: boolean): void {
    if (phase.phase === "stopped") return;
    let cancel: () => void = () => undefined;
    enter({ phase: "waiting", shown, resume, cancel }, { state: shown });
    if (phase.phase !== "waiting") return;
    const delay = shown === "connecting" ? 0 : reconnectDelayMs;
    cancel = schedule(delay, () => {
      if (phase.phase !== "waiting" || phase.cancel !== cancel) return;
      openStream(resume);
    });
    if (phase.phase !== "waiting") return;
    enter({ phase: "waiting", shown, resume, cancel });
  }

  function openStream(resume: boolean): void {
    if (phase.phase === "stopped") return;
    const lastEventId = resume ? baseline.held?.cursorId : undefined;
    const generation = baseline.authority?.generation;
    const lastProjectionGeneration = lastEventId === undefined || generation === undefined ? undefined : generation;
    const identity = ++nextIdentity;
    deps.rows?.reopened();
    const stream = deps.transport.openStream(`/events/v1?topics=dashboard-day:${day}${run === undefined ? "" : `,run:${run}`}${DEFER_MONTH_COUNTS_QUERY}`, {
      ...(lastEventId === undefined ? {} : { lastEventId }),
      ...(lastProjectionGeneration === undefined ? {} : { lastProjectionGeneration }),
      onMessage: (message) => {
        if (!currentStream(identity, stream)) return;
        let envelope: DashboardStreamEnvelope;
        try {
          envelope = DashboardStreamEnvelopeSchema.parse(isolateInvalidPanels(JSON.parse(message.data)));
        } catch (error) {
          stop(protocolError(`malformed stream envelope: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
        try {
          handleEnvelope(envelope);
        } catch (error) {
          stop(error instanceof DashboardClientError
            ? error
            : protocolError(error instanceof Error ? error.message : String(error)));
        }
      },
    });
    enter({ phase: "open", identity, stream });
    stream.done.then(
      () => {
        if (!currentStream(identity, stream)) return;
        enterWaiting("reconnecting", true);
      },
      (reason: unknown) => {
        if (!currentStream(identity, stream)) return;
        if (reconnectableStreamFailure(reason)) {
          enterWaiting("reconnecting", true);
          return;
        }
        stop(streamFailure(reason));
      },
    );
  }

  function requireGreeted(): Extract<StreamPhase, { phase: "greeted" }> | undefined {
    if (phase.phase === "stopped") return undefined;
    if (phase.phase !== "greeted") {
      stop(protocolError("day-stream-hello-missing"));
      return undefined;
    }
    return phase;
  }

  function cursorNumber(cursor: string): number | undefined {
    const match = CURSOR_PATTERN.exec(cursor);
    if (match === null) {
      stop(protocolError(`envelope carries malformed cursor ${cursor}`));
      return undefined;
    }
    return Number(match[1]);
  }

  function revisionIn(held: DashboardDayWire): (runId: string) => number | undefined {
    return runId => held.queueSurfaces.find(row => row.runId === runId)?.rowRevision;
  }

  function applyHello(envelope: EnvelopeOf<"hello">): void {
    if (phase.phase !== "open" && phase.phase !== "greeted") return;
    const current = phase;
    const previous = baseline.authority;
    const differs = previous !== undefined && (
      envelope.projectionGeneration !== previous.generation || envelope.descriptorHash !== previous.descriptorHash
    );
    const held = differs ? undefined : baseline.held;
    if (differs) deps.rows?.reset();
    baseline = {
      authority: { generation: envelope.projectionGeneration, descriptorHash: envelope.descriptorHash },
      ...(held === undefined ? {} : { held }),
    };
    const health = current.phase === "greeted" ? current.health : "pending";
    enter({ phase: "greeted", identity: current.identity, stream: current.stream, health });
    if (differs && phase.phase === "greeted") {
      deps.onState({ state: "connecting" });
      if (health !== "pending") deps.onState({ state: health });
    }
  }

  function applyHealth(envelope: EnvelopeOf<"health">): void {
    const greeted = requireGreeted();
    if (greeted === undefined) return;
    enter(
      { phase: "greeted", identity: greeted.identity, stream: greeted.stream, health: envelope.state },
      { state: envelope.state },
    );
  }

  function applyPublication(envelope: EnvelopeOf<"notification-publication">): void {
    const greeted = requireGreeted();
    if (greeted === undefined) return;
    const authority = baseline.authority;
    if (authority === undefined
        || envelope.day !== day
        || envelope.descriptorHash !== authority.descriptorHash
        || envelope.projectionGeneration !== authority.generation) {
      stop(protocolError("notification-publication-authority-mismatch"));
      return;
    }
    if (baseline.held === undefined || greeted.health !== "live") {
      stop(protocolError("notification-publication-baseline-missing"));
      return;
    }
    if (deps.publications === undefined) return;
    if (envelope.publication.actorId !== deps.publications.actorId) {
      stop(protocolError("notification-publication-actor-mismatch"));
      return;
    }
    if (published.has(envelope.publication.sourceId)) return;
    published.add(envelope.publication.sourceId);
    deps.rows?.applyNotification(envelope.listed);
    deps.publications.onPublication({ publication: envelope.publication, listed: envelope.listed, target: envelope.target });
  }

  function applySnapshot(envelope: EnvelopeOf<"snapshot">): void {
    if (requireGreeted() === undefined) return;
    const cursor = cursorNumber(envelope.cursor);
    if (cursor === undefined || phase.phase !== "greeted") return;
    const authority = baseline.authority;
    if (envelope.payload.day !== day) {
      stop(protocolError("day-request-identity-mismatch"));
      return;
    }
    if (authority === undefined
        || envelope.payload.descriptorHash !== authority.descriptorHash
        || envelope.payload.projectionGeneration !== authority.generation) {
      stop(protocolError("day-stream-authority-mismatch"));
      return;
    }
    if (envelope.payload.snapshotCursor !== envelope.cursor) {
      stop(protocolError("day-stream-cursor-mismatch"));
      return;
    }
    if (baseline.held !== undefined && cursor < baseline.held.cursorNumber) return;
    baseline = {
      authority,
      held: { snapshot: envelope.payload, cursorNumber: cursor, cursorId: envelope.cursor },
    };
    deps.rows?.apply(envelope.rows, revisionIn(envelope.payload));
    monthCounts = snapshotMonthCounts(envelope);
    deps.onDay(envelope.payload, envelope.cursor, monthCounts);
  }

  function applyChange(envelope: EnvelopeOf<"change">): void {
    if (requireGreeted() === undefined) return;
    const cursor = cursorNumber(envelope.cursor);
    if (cursor === undefined || phase.phase !== "greeted") return;
    const after = cursorNumber(envelope.after);
    if (after === undefined || phase.phase !== "greeted") return;
    const held = baseline.held;
    if (held !== undefined && cursor <= held.cursorNumber) return;
    if (held === undefined || after > held.cursorNumber) {
      clearHeld();
      enterWaiting("connecting", false);
      return;
    }
    let next = held.snapshot;
    if (envelope.day !== undefined) {
      try {
        next = applyDashboardDayPatch(held.snapshot, envelope.day);
      } catch (error) {
        if (error instanceof DashboardClientError && error.kind === "protocol") {
          clearHeld();
          enterWaiting("connecting", false);
          return;
        }
        throw error;
      }
    }
    if (envelope.monthCountResult !== undefined) ({ day: next, state: monthCounts } = applyMonthCountResult(next, envelope.monthCountResult));
    const authority = baseline.authority;
    baseline = {
      ...(authority === undefined ? {} : { authority }),
      held: { snapshot: next, cursorNumber: cursor, cursorId: envelope.cursor },
    };
    deps.rows?.apply(envelope.rows, revisionIn(next));
    if (envelope.day !== undefined || envelope.monthCountResult !== undefined) deps.onDay(next, envelope.cursor, monthCounts);
  }

  function handleEnvelope(envelope: DashboardStreamEnvelope): void {
    switch (envelope.type) {
      case "hello":
        applyHello(envelope);
        return;
      case "health":
        applyHealth(envelope);
        return;
      case "reset-required":
        if (requireGreeted() === undefined) return;
        clearHeld();
        enterWaiting("connecting", false);
        return;
      case "notification-publication":
        applyPublication(envelope);
        return;
      case "run-notes":
        if (requireGreeted() === undefined) return;
        if (envelope.runId !== run || envelope.projectionGeneration !== baseline.authority?.generation || baseline.held === undefined) {
          stop(protocolError("run-notes-stream-authority-mismatch"));
          return;
        }
        deps.rows?.applyRunNotes(envelope);
        return;
      case "snapshot":
        applySnapshot(envelope);
        return;
      case "change":
        applyChange(envelope);
        return;
      default: {
        const unexpected: never = envelope;
        throw protocolError(`unhandled stream envelope ${JSON.stringify(unexpected)}`);
      }
    }
  }

  enter(phase, { state: "connecting" });
  openStream(false);
  function select(value: string | undefined): void {
    const next = runOf(value);
    if (next === run || phase.phase === "stopped") return;
    run = next;
    deps.rows?.open(run);
    if (phase.phase !== "waiting") openStream(true);
  }

  return Object.freeze({ select, close: (): void => stop() });
}
