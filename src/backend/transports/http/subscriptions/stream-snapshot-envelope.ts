import type { DashboardStreamEnvelope, StreamRow } from "../../../../models/dashboard/subscription.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../../models/dashboard/projection.js";
import type { QueuePatchBasis } from "../../../runs/projections/run-queue-projection.js";
import type { ProjectionCursor, UnstampedChange } from "./stream-outbox.js";

export type SnapshotEnvelope = Extract<DashboardStreamEnvelope, { type: "snapshot" }>;

export interface FramedDay {
  readonly cursor: ProjectionCursor;
  readonly position: number;
  readonly processRevision?: number | undefined;
  readonly validUntil?: number | undefined;
  readonly payloadJson: string;
  readonly payload: DashboardDayWire | undefined;
  readonly patchBasis: QueuePatchBasis | undefined;
  readonly statusPatch: UnstampedChange | undefined;
  readonly monthCountsPending?: true;
  bare?: SnapshotEnvelope;
}

const FRAMED_TEXT = Symbol("dashboard-stream-framed-text");

export function framedSnapshotEnvelope(frame: FramedDay, rows: readonly StreamRow[]): SnapshotEnvelope {
  let payload = frame.payload;
  const envelope = {
    type: "snapshot" as const, topic: "dashboard-day" as const, cursor: frame.cursor, position: frame.position,
    get payload(): DashboardDayWire { return payload ??= DashboardDayWireSchema.parse(JSON.parse(frame.payloadJson)); },
    ...(frame.monthCountsPending === true ? { monthCountsPending: true as const } : {}),
    rows: [...rows],
  };
  const pending = frame.monthCountsPending === true ? '"monthCountsPending":true,' : "";
  const text = `{"type":"snapshot","topic":"dashboard-day","cursor":${JSON.stringify(frame.cursor)},"position":${JSON.stringify(frame.position)},`
    + `${pending}"payload":${frame.payloadJson},"rows":${JSON.stringify(envelope.rows)}}`;
  Object.defineProperty(envelope, FRAMED_TEXT, { value: text });
  return Object.freeze(envelope);
}

export function framedEnvelopeText(envelope: DashboardStreamEnvelope): string | undefined {
  const text: unknown = Object.getOwnPropertyDescriptor(envelope, FRAMED_TEXT)?.value;
  return typeof text === "string" ? text : undefined;
}
