import { DashboardStreamEnvelopeSchema, type NotificationArrival } from "../../../../models/dashboard/subscription.js";
import { ProjectionGenerationSchema } from "../../../../models/dashboard/primitives.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { RunQueueProjectionChange } from "../../../runs/projections/run-queue-projection.js";
import type { NotificationTarget } from "../../../../models/notifications/notification-target.js";
import type { NotificationPublication } from "../../../runs/notifications/inbox.js";
import type { DashboardStreamHubDeps } from "./dashboard-stream.js";
import type { StreamRunPanels } from "./stream-run-panel.js";
import type { InboxPosition } from "./stream-sync-rows.js";
import type { StreamSnapshots } from "./stream-snapshot.js";
import { cursorNumber, type StreamOutbox, type StreamReplay, type PublicationEnvelope, type UnstampedChange, type UnstampedPublication } from "./stream-outbox.js";

type StreamArrival = NotificationArrival & { position?: InboxPosition };

interface ChangeSources {
  projection: DashboardStreamHubDeps["projection"];
  subscribers: ReadonlySet<StreamOutbox>;
  replay: StreamReplay;
  snapshots: StreamSnapshots;
  runPanels: StreamRunPanels;
}

export function publicationFor(publication: UnstampedPublication, day: string): PublicationEnvelope {
  const envelope = DashboardStreamEnvelopeSchema.parse({ ...publication, day });
  if (envelope.type !== "notification-publication") throw new Error("dashboard stream publication parsed as another envelope");
  return envelope;
}

export function unstampedChange(input: Omit<UnstampedChange, "type" | "topic">): UnstampedChange {
  const envelope = DashboardStreamEnvelopeSchema.parse({ type: "change", topic: "dashboard-day", after: input.cursor, ...input, rows: [] });
  if (envelope.type !== "change") throw new Error("dashboard stream change parsed as another envelope");
  const { after: _after, rows: _rows, ...change } = envelope;
  return Object.freeze(change);
}

function subscribeModel(sources: ChangeSources, publications: Extract<DashboardStreamHubDeps["notificationPublications"], { resolve: unknown }>,
  deliver: (event: NotificationPublication, arrival: StreamArrival) => void) {
  const owner = new AbortController();
  let pending = Promise.resolve();
  const unsubscribe = publications.subscribe(event => {
    if (event.notification.actorId !== LOCAL_OPERATOR_ACTOR_ID) return;
    const generation = sources.projection.generation();
    const current = () => !owner.signal.aborted && generation === sources.projection.generation();
    pending = pending.then(async () => {
      if (!current()) return;
      const arrival = await publications.resolve(event, owner.signal);
      if (current()) deliver(event, arrival);
    }).catch(() => {
      if (!current()) return;
      const cursor = sources.projection.takeCursor();
      const number = cursorNumber(cursor);
      if (number === undefined) throw new Error(`projection produced a malformed cursor: ${cursor}`);
      sources.replay.retain({ cursorNumber: number, kind: "snapshot" });
      for (const subscriber of sources.subscribers) subscriber.reset({ type: "reset-required", reason: "cursor-expired", cursor });
    });
  });
  return () => {
    owner.abort();
    unsubscribe();
  };
}

export function subscribePublications(deps: DashboardStreamHubDeps, sources: ChangeSources) {
  const publications = deps.notificationPublications;
  if (publications === undefined) return undefined;
  const deliver = (publication: NotificationPublication, arrival: StreamArrival) => {
    const wire = arrival.publication;
    if (wire.sourceId !== publication.sourceId || wire.actorId !== publication.notification.actorId
      || wire.notification.notificationId !== publication.notification.notificationId) throw new Error("NOTIFICATION_PUBLICATION_IDENTITY_MISMATCH");
    publish(sources, arrival);
    deps.notificationList?.notePublication?.(arrival.listed);
  };
  if ("resolve" in publications) return subscribeModel(sources, publications, deliver);
  return publications.subscribe(publication => {
    if (publication.notification.actorId !== LOCAL_OPERATOR_ACTOR_ID) return;
    const projected = publications.project(publication);
    let target: NotificationTarget;
    try {
      target = publications.target(publication);
    } catch {
      target = { kind: "refused", reason: "target-unavailable" };
    }
    deliver(publication, { ...projected, target });
  });
}

function publish(sources: ChangeSources, { publication: wire, listed, target, position }: StreamArrival): void {
  const cursor = sources.projection.takeCursor();
  const cursorValue = cursorNumber(cursor);
  if (cursorValue === undefined) throw new Error(`projection produced a malformed cursor: ${cursor}`);
  const unstamped: UnstampedPublication = Object.freeze({
    type: "notification-publication", cursor, descriptorHash: FingerprintSchema.parse(sources.projection.descriptorSetHash()),
    projectionGeneration: ProjectionGenerationSchema.parse(sources.projection.generation()), publication: wire, listed, target,
  });
  sources.snapshots.notePublication(cursorValue);
  sources.replay.retain({ cursorNumber: cursorValue, kind: "publication", publication: unstamped });
  for (const subscriber of sources.subscribers) {
    const held = subscriber.entries?.find(entry => entry.kind === "pending-snapshot");
    if (held?.request.origin === "handoff") {
      const prior = held.request.publications;
      const covered = prior === undefined ? position : position !== undefined && prior.position?.generation === position.generation
        ? { generation: position.generation, seq: Math.max(position.seq, prior.position.seq) } : undefined;
      held.request.publications = { cursor: cursorValue, position: covered };
      continue;
    }
    subscriber.push({ kind: "ready", envelope: publicationFor(unstamped, subscriber.day) });
  }
}

function publishLogChanges(sources: ChangeSources, change: Extract<RunQueueProjectionChange, { kind: "runs" }>): void {
  const through = sources.projection.logPosition?.();
  const owed = [...sources.subscribers].filter(owner => owner.isOpen && owner.run !== undefined && change.runIds.includes(owner.run));
  if (owed.length === 0) return;
  const cursor = sources.projection.takeCursor();
  const position = change.position;
  const refresh: StreamOutbox[] = [];
  const key = owed.some(owner => owner.coverageKey !== undefined) ? sources.runPanels.coverageKey() : undefined;
  for (const owner of owed) {
    if (key === undefined || owner.coverageKey !== key || owner.run === undefined
      || through === undefined || owner.logsPosition === undefined || owner.logsPosition < through || owner.pending > 0) {
      refresh.push(owner);
      continue;
    }
    const confirmed = unstampedChange({ cursor, position, logsThrough: { runId: owner.run, position: through } });
    owner.push({ kind: "change", change: confirmed, rows: [], sync: [], reads: [] });
  }
  if (refresh.length === 0) return;
  const update = unstampedChange({ cursor, position });
  const readsFor = sources.runPanels.readsFor(refresh);
  for (const owner of refresh) owner.push({ kind: "change", change: update, rows: [], sync: [], reads: readsFor(owner) });
}

export function onProjectionChange(sources: ChangeSources, change: RunQueueProjectionChange): void {
  if (change.kind === "generation") {
    const reset = DashboardStreamEnvelopeSchema.parse({
      type: "reset-required",
      reason: "generation-changed",
      cursor: change.cursor,
    });
    if (reset.type !== "reset-required") throw new Error("dashboard stream reset parsed as another envelope");
    sources.replay.reset();
    sources.snapshots.reset();
    sources.runPanels.clearRetries();
    for (const subscriber of sources.subscribers) subscriber.reset(reset);
    return;
  }
  if (change.kind === "runs") {
    publishLogChanges(sources, change);
    return;
  }
  const cursor = cursorNumber(change.cursor);
  if (cursor === undefined) throw new Error(`projection produced a malformed cursor: ${change.cursor}`);
  if (change.kind === "snapshot") {
    sources.replay.retain({ cursorNumber: cursor, kind: "snapshot" });
    sources.snapshots.publish(change, cursor, sources.subscribers);
    return;
  }
  const unstamped = unstampedChange({ cursor: change.cursor, position: change.position, day: change.patch });
  sources.replay.retain({ cursorNumber: cursor, kind: "change", day: change.day, change: unstamped });
  const target = change.patch.target.runId;
  const everyDay = change.patch.operation === "advance-queue-revision";
  const servesDay = (day: string): boolean => everyDay || day === change.day;
  const owed = [...sources.subscribers].filter(subscriber => servesDay(subscriber.day) || subscriber.run === target);
  const readsFor = sources.runPanels.readsFor(owed.filter(subscriber => subscriber.run === target));
  const rowsOnly = owed.some(subscriber => !servesDay(subscriber.day))
    ? unstampedChange({ cursor: change.cursor, position: change.position }) : undefined;
  for (const subscriber of owed) {
    const shared = servesDay(subscriber.day) ? unstamped : rowsOnly;
    if (shared === undefined) throw new Error("dashboard stream rows-only change was not built for another day's subscriber");
    subscriber.push({ kind: "change", change: shared, rows: [], sync: [], reads: readsFor(subscriber) });
  }
}

