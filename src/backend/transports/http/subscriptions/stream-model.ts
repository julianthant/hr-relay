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
  panel?(id: RunId, body: string, signal: AbortSignal): ReturnType<DashboardStreamRunPanels["read"]>;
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
  body?: string;
}

interface Topic {
  readonly day: Pinned;
  readonly panel?: Pinned;
}

function changed(frame: Live, pin: Pinned | undefined) {
  if (pin === undefined) return undefined;
  if (frame.failed?.some(item => item.key === pin.key)) throw new DashboardReadModelError();
  const view = frame.views.find(item => item.key === pin.key);
  if (view === undefined) return undefined;
  const seq = view.bodySeq ?? frame.seq;
  if (seq < pin.seq) return undefined;
  const updated = seq > pin.seq || (pin.body !== undefined && pin.body !== view.body);
  pin.body = view.body;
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

export function subscribeModelStream(stream: ModelStream, sources: Sources, close: (owner: StreamOutbox) => void) {
  const { model, onModelFrame } = stream;
  if (model === undefined || onModelFrame === undefined) throw new DashboardReadModelError();
  const owners = new Map<StreamOutbox, Topic>();
  const failures = new WeakMap<StreamOutbox, DashboardReadModelError>();
  let { generation, seq } = model.position();
  const fail = (owner: StreamOutbox, cause?: unknown) => {
    const error = new DashboardReadModelError(cause);
    failures.set(owner, error);
    owner.framed?.reject(error);
    close(owner);
  };
  const unsubscribe = onModelFrame(frame => {
    if (frame.state === "rebuilding") {
      for (const owner of sources.subscribers) owner.rebuilding = true;
      return;
    }
    if (frame.state === "degraded") {
      for (const owner of sources.subscribers) fail(owner);
      return;
    }
    if (generation !== model.position().generation) {
      generation = model.position().generation;
      seq = frame.seq;
      for (const owner of sources.subscribers) owner.rebuilding = false;
      boundary(sources, true);
      return;
    }
    if (seq !== frame.seq && owners.size === 0) boundary(sources, false);
    seq = frame.seq;
    try { deliver(sources, stream, frame, owners); }
    catch (error) { for (const owner of sources.subscribers) fail(owner, error); }
  });
  return { unsubscribe, connect(owner: StreamOutbox, position: number) {
    const signal = owner.monthCountRead.signal;
    const topic: Topic = { day: { key: `queue-day:${owner.day}`, seq: position },
      ...(owner.run === undefined ? {} : { panel: { key: `run-panel:${owner.run}`, seq: position } }) };
    if (!signal.aborted) {
      owners.set(owner, topic);
      signal.addEventListener("abort", () => { owners.delete(owner); }, { once: true });
      const rejected = (error: unknown) => { if (!signal.aborted) fail(owner, error); };
      void model.open(topic.day.key, signal).catch(rejected);
      if (topic.panel !== undefined) void model.open(topic.panel.key, signal).catch(rejected);
    }
    return () => {
      const failure = failures.get(owner);
      if (failure !== undefined) throw failure;
    };
  } };
}
