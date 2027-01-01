import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { ModelFrame, ViewBody, ViewKey } from "../../../storage/sqlite/read-model/model-protocol.js";
import { DashboardReadModelError } from "../../../storage/sqlite/authority-errors.js";
import { decodeLaneDay } from "../../../runs/projections/run-queue-projection.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import { onProjectionChange, unstampedChange } from "./stream-changes.js";
import { cursorNumber, type StreamOutbox } from "./stream-outbox.js";
import type { DashboardStreamRunPanels } from "./stream-run-panel.js";

type Sources = Parameters<typeof onProjectionChange>[0];
type Live = Extract<ModelFrame, { state: "live" }>;
export interface ModelStream extends Pick<DashboardReadLanes, "model" | "onModelFrame"> {
  queueFacts?(this: void): { revision: number; facts: unknown };
  panel?(id: RunId, body: string, signal: AbortSignal): ReturnType<DashboardStreamRunPanels["read"]>;
}

export function modelPanelRecovery({ model, panel }: ModelStream): DashboardStreamRunPanels["read"] {
  return async (id, signal) => {
    if (model === undefined || panel === undefined || model.position().state === "degraded") throw new DashboardReadModelError();
    const key = `run-panel:${id}` as const;
    const cached = model.body(key);
    if (cached !== undefined) return panel(id, cached.body, signal);
    const owner = new AbortController();
    try {
      const body = await model.open(key, AbortSignal.any([owner.signal, signal]));
      return await panel(id, body, signal);
    } finally { owner.abort(); }
  };
}

function snapshot(sources: Sources, day: string, view: ViewBody, position: number) {
  const { projection } = sources;
  const { dayJson, facts } = decodeLaneDay(view.body);
  const cursor = projection.takeCursor();
  const number = cursorNumber(cursor);
  if (number === undefined || facts.position !== position) throw new DashboardReadModelError();
  const generation = projection.generation();
  const payloadJson = projection.stampDay(day, { dayJson, facts, generation, dispatchCursor: number,
    foldedHere: false, wire: undefined, current: () => projection.generation() === generation }, number);
  sources.replay.retain({ cursorNumber: number, kind: "snapshot" });
  return { cursor, position, payloadJson, patchBasis: facts.patchBasis, payload: undefined, statusPatch: undefined };
}

interface Pinned {
  readonly key: ViewKey;
  seq: number;
  value?: string | number;
  needsBaseline?: true;
  processRevision?: number;
}

interface Topic {
  readonly day: Pinned;
  readonly panel?: Pinned;
}

function changed(frame: Live, pin: Pinned | undefined) {
  if (pin === undefined) return undefined;
  const view = frame.views.find(item => item.key === pin.key);
  if (view === undefined) return undefined;
  const seq = view.bodySeq ?? frame.seq;
  if (seq < pin.seq) return undefined;
  const day = pin.key.startsWith("queue-day:");
  if (day && pin.processRevision !== undefined && (view.processRevision ?? -1) < pin.processRevision) return undefined;
  const value = day ? view.processRevision : view.body;
  const updated = pin.needsBaseline === true || seq > pin.seq || (pin.value !== undefined && pin.value !== value);
  if (day && view.processRevision !== undefined) pin.processRevision = view.processRevision;
  delete pin.needsBaseline;
  pin.value = value;
  pin.seq = seq;
  return updated ? view : undefined;
}

function deliver(sources: Sources, stream: ModelStream, frame: Live, owners: Map<StreamOutbox, Topic>) {
  const days = new Map<string, ReturnType<typeof snapshot>>();
  const panels = new Map<RunId, string>();
  const recipients: StreamOutbox[] = [];
  const updates = new Map<StreamOutbox, ReturnType<typeof snapshot> | undefined>();
  for (const [owner, topic] of owners) {
    if (!owner.isOpen) continue;
    const day = changed(frame, topic.day);
    const panel = changed(frame, topic.panel);
    if (day === undefined && panel === undefined) continue;
    if (day !== undefined && !days.has(owner.day)) days.set(owner.day, snapshot(sources, owner.day, day, topic.day.seq));
    if (panel !== undefined && owner.run !== undefined) {
      panels.set(owner.run, panel.body);
      recipients.push(owner);
    }
    updates.set(owner, day === undefined ? undefined : days.get(owner.day));
  }
  if (updates.size === 0) return;
  const reads = sources.runPanels.readsFor(recipients, (id, signal) => {
    const body = panels.get(id);
    if (body === undefined || stream.panel === undefined) throw new DashboardReadModelError();
    return stream.panel(id, body, signal);
  });
  for (const [owner, day] of updates) {
    const rows = { rows: [], sync: [], reads: reads(owner) };
    if (day !== undefined) owner.push({ kind: "snapshot", frame: day, ...rows });
    else owner.push({ kind: "change", change: unstampedChange({ cursor: sources.projection.takeCursor(), position: frame.seq }), ...rows });
  }
}

function boundary(sources: Sources, reset: boolean) {
  const cursor = sources.projection.takeCursor();
  if (reset) onProjectionChange(sources, { kind: "generation", cursor });
  const number = cursorNumber(cursor);
  if (number === undefined) throw new DashboardReadModelError();
  sources.replay.retain({ kind: "snapshot", cursorNumber: number });
}

function watchWorkerFacts(stream: ModelStream, owners: Map<StreamOutbox, Topic>, fail: (owner: StreamOutbox, error: unknown) => void) {
  const { model, queueFacts } = stream;
  if (model === undefined || queueFacts === undefined) return;
  let revision = queueFacts().revision;
  return () => {
    const first = owners.entries().next().value;
    if (first === undefined || model.position().state !== "live") return;
    const current = queueFacts();
    if (revision === current.revision) return;
    revision = current.revision;
    for (const { day } of owners.values()) day.processRevision = Math.max(day.processRevision ?? revision, revision);
    const [owner, topic] = first;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner.monthCountRead.signal]);
    void model.open(topic.day.key, signal, { revision, facts: JSON.stringify(current.facts) })
      .catch((error: unknown) => { if (!signal.aborted) fail(owner, error); })
      .finally(() => controller.abort());
  };
}

type TopicOwners = { owners: Map<StreamOutbox, Topic>; fail: (owner: StreamOutbox, error: unknown) => void };

function deliverFrame(sources: Sources, stream: ModelStream, frame: Live, { owners, fail }: TopicOwners): void {
  if (frame.failed?.length) {
    const refused = new Map(frame.failed.map(item => [item.key, item.cause]));
    for (const [owner, topic] of owners) {
      const cause = refused.get(topic.day.key) ?? (topic.panel === undefined ? undefined : refused.get(topic.panel.key));
      if (cause !== undefined) fail(owner, cause);
    }
  }
  try { deliver(sources, stream, frame, owners); }
  catch (error) { for (const owner of sources.subscribers) fail(owner, error); }
}

type OpeningBaseline = { position: number; resumed: boolean; processRevision: number | undefined };

function pinTopics(owner: StreamOutbox, { position, resumed, processRevision }: OpeningBaseline, stream: ModelStream, context: TopicOwners) {
  const signal = owner.monthCountRead.signal;
  if (signal.aborted) return;
  const { model } = stream;
  if (model === undefined) throw new DashboardReadModelError();
  const current = stream.queueFacts?.();
  const minimumRevision = Math.max(processRevision ?? -1, current?.revision ?? -1);
  const needsBaseline = resumed || (processRevision === undefined && current !== undefined);
  const day: Pinned = { key: `queue-day:${owner.day}`, seq: position,
    ...(needsBaseline ? { needsBaseline: true } : {}),
    ...(processRevision === undefined ? {} : { value: processRevision }),
    ...(minimumRevision < 0 ? {} : { processRevision: minimumRevision }) };
  const topic: Topic = { day, ...(owner.run === undefined ? {} : { panel: { key: `run-panel:${owner.run}`, seq: position } }) };
  context.owners.set(owner, topic);
  signal.addEventListener("abort", () => { context.owners.delete(owner); }, { once: true });
  const rejected = (error: unknown) => { if (!signal.aborted) context.fail(owner, error); };
  const queue = current === undefined ? undefined : { revision: current.revision, facts: JSON.stringify(current.facts) };
  void model.open(topic.day.key, signal, queue).catch(rejected);
  if (topic.panel !== undefined) void model.open(topic.panel.key, signal).catch(rejected);
}

function modelHold(model: NonNullable<ModelStream["model"]>, close: (owner: StreamOutbox) => void) {
  return (owner?: StreamOutbox): boolean => {
    const { state } = model.position();
    if (state === "degraded") {
      if (owner !== undefined) close(owner);
      throw new DashboardReadModelError();
    }
    const held = state === "rebuilding";
    if (owner !== undefined) owner.rebuilding = held;
    return held;
  };
}

export function subscribeModelStream(stream: ModelStream, sources: Sources, close: (owner: StreamOutbox) => void) {
  const { model, onModelFrame } = stream;
  if (model === undefined || onModelFrame === undefined) throw new DashboardReadModelError();
  const owners = new Map<StreamOutbox, Topic>();
  const failures = new WeakMap<StreamOutbox, DashboardReadModelError>();
  let { generation, seq, state } = model.position();
  const fail = (owner: StreamOutbox, cause?: unknown) => {
    const error = new DashboardReadModelError(cause);
    failures.set(owner, error);
    owner.framed?.reject(error);
    close(owner);
  };
  const unsubscribe = onModelFrame(frame => {
    if (frame.state === "rebuilding") {
      state = "rebuilding";
      for (const owner of sources.subscribers) owner.rebuilding = true;
      return;
    }
    if (frame.state === "degraded") {
      state = "degraded";
      for (const owner of sources.subscribers) fail(owner);
      return;
    }
    const nextGeneration = model.position().generation;
    const reset = generation !== nextGeneration || (state === "rebuilding" && sources.subscribers.size > 0);
    state = "live";
    if (reset) {
      generation = nextGeneration;
      seq = frame.seq;
      for (const owner of sources.subscribers) owner.rebuilding = false;
      boundary(sources, true);
      return;
    }
    if (seq !== frame.seq && !frame.views.some(view => view.key.startsWith("queue-day:") && view.pinned)) boundary(sources, false);
    seq = frame.seq;
    deliverFrame(sources, stream, frame, { owners, fail });
  });
  const hold = modelHold(model, close);
  return {
    unsubscribe, refreshWorkers: watchWorkerFacts(stream, owners, fail), hold,
    connect(owner: StreamOutbox, baseline: OpeningBaseline) {
      if (!hold(owner)) pinTopics(owner, baseline, stream, { owners, fail });
      return () => {
        const failure = failures.get(owner);
        if (failure !== undefined) throw failure;
      };
    },
  };
}
