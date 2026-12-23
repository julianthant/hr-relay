import type { DashboardStreamEnvelope } from "../../../../models/dashboard/subscription.js";
import { DashboardSnapshotOvertakenError } from "../../../runs/commands/refusals.js";
import type { StreamOutbox, UnstampedChange } from "./stream-outbox.js";
import { recordReadFailure, type StreamReadDiagnostics } from "./stream-read-diagnostics.js";
import type { SnapshotProjection } from "./stream-snapshot.js";

const debugA4f2 = (label: string): void => console.log(`[DEBUG-a4f2] ${(performance.timeOrigin + performance.now()).toFixed(1)} ${label}`);

interface MonthCountSource {
  readonly projection: SnapshotProjection;
  readonly change: (input: Omit<UnstampedChange, "type" | "topic">) => UnstampedChange;
  readonly diagnostics?: StreamReadDiagnostics;
}

async function publishCounts(subscriber: StreamOutbox, { projection, change, diagnostics }: MonthCountSource): Promise<void> {
  const generation = projection.generation();
  const signal = subscriber.monthCountRead.signal;
  const current = () => subscriber.isOpen && !signal.aborted && generation === projection.generation();
  const publish = (monthCountResult: NonNullable<UnstampedChange["monthCountResult"]>) => subscriber.push({
    kind: "change", change: change({ cursor: projection.takeCursor(), position: projection.position(), monthCountResult }),
    rows: [], sync: [], reads: [],
  });
  try {
    for (let attempt = 0; attempt < 3 && current(); attempt += 1) {
      debugA4f2("counts: day read starts");
      const pending = projection.requestDashboardDay(subscriber.day, { signal, monthCountsFollowup: true });
      debugA4f2("counts: day read returned to the event loop");
      const read = await pending;
      if (!current()) return;
      if (!read.current()) continue;
      if (!read.foldedHere) await projection.whenFolded(read.facts.position, signal);
      if (!current()) return;
      if (!read.current() || read.facts.position !== projection.position()) continue;
      const counts = read.facts.patchBasis?.counts.monthCounts;
      if (counts === undefined) throw new Error("dashboard stream month-count proof is missing");
      publish({ state: "available", value: counts });
      return;
    }
    if (current()) throw new DashboardSnapshotOvertakenError();
  } catch (error) {
    if (!current()) return;
    recordReadFailure(diagnostics, { area: "month-counts", fallback: "ROW_REFUSAL_UNDESCRIBED", error });
    publish({ state: "unavailable", code: "DASHBOARD_READ_FAILED" });
  }
}

interface StreamHandoff {
  readonly initial: readonly DashboardStreamEnvelope[];
  readonly resumed: boolean;
  readonly deferMonthCounts?: true;
}

export function dayStreamReader(subscriber: StreamOutbox, handoff: StreamHandoff, source: MonthCountSource): () => Promise<DashboardStreamEnvelope | undefined> {
  if (handoff.deferMonthCounts !== true) return () => subscriber.read();
  let ready = handoff.resumed || handoff.initial.some(envelope => envelope.type === "snapshot" && envelope.monthCountsPending === true);
  let owed = true;
  return async () => {
    if (ready && owed) {
      owed = false;
      void publishCounts(subscriber, source);
    }
    const envelope = await subscriber.read();
    ready ||= envelope?.type === "snapshot" && envelope.monthCountsPending === true;
    return envelope;
  };
}
