import type { StreamRow } from "../../../../models/dashboard/subscription.js";
import type { DashboardDayRead, RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { statusOnly } from "./stream-delivery.js";
import { cursorNumber, type SnapshotRequest, type StreamOutbox as Subscriber } from "./stream-outbox.js";
import type { InboxPosition } from "./stream-sync-rows.js";

export type InboxProof = { row: StreamRow; position: InboxPosition | undefined };

export function handoffBaseline(request: SnapshotRequest, read: DashboardDayRead, proof: InboxProof | undefined,
  { projection, lastPublication, lastSnapshotChange }: { projection: Pick<RunQueueProjection, "foldCursor">; lastPublication: number; lastSnapshotChange: number }) {
  let baseline = read.dispatchCursor;
  if (!read.foldedHere) {
    const fold = projection.foldCursor(read.facts.position);
    if (fold.state !== "at") return undefined;
    baseline = Math.max(fold.cursor, baseline);
  }
  if (baseline < lastSnapshotChange) return undefined;
  if (proof === undefined) return baseline;
  const publications = request.publications;
  if (publications?.cursor !== lastPublication || publications.position === undefined || proof.position === undefined
    || publications.position.generation !== proof.position.generation || publications.position.seq > proof.position.seq) return undefined;
  const cursor = Math.max(baseline, lastPublication);
  return crossesQueuedChange(request, read.dispatchCursor, cursor, baseline) ? undefined : cursor;
}

function crossesQueuedChange(request: SnapshotRequest, dispatch: number, cursor: number, folded: number) {
  for (const subscriber of request.subscribers) {
    for (const entry of subscriber.entries ?? []) {
      if (entry.kind !== "change" || statusOnly(entry)) continue;
      const at = cursorNumber(entry.change.cursor);
      if (at === undefined) return true;
      if (at <= dispatch || at > cursor) continue;
      if (entry.change.day === undefined || at > folded) return true;
    }
  }
  return false;
}

export function snapshotInboxOwners(request: SnapshotRequest, position: number, baseline: number): Set<Subscriber> | undefined {
  const inboxOwners = new Set<Subscriber>();
  for (const subscriber of request.subscribers) {
    const entries = subscriber.entries;
    if (entries === undefined) continue;
    const place = entries.findIndex(entry => entry.kind === "pending-snapshot" && entry.request === request);
    const behind = entries.slice(place + 1);
    const unproved = behind.some(entry => entry.kind === "change" && entry.change.day !== undefined
      && entry.change.day.operation !== "advance-queue-revision"
      && (cursorNumber(entry.change.cursor) ?? 0) > baseline && entry.change.position <= position);
    if (unproved) return undefined;
    if (request.origin === "handoff" || behind.some(entry => entry.kind === "change" && (cursorNumber(entry.change.cursor) ?? 0) <= baseline
      && (entry.rows.some(row => row.model === "notification-list") || entry.sync.some(read => read.model === "notification-list")))) {
      inboxOwners.add(subscriber);
    }
  }
  return inboxOwners;
}
