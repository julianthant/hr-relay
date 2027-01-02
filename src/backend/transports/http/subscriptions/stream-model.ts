import { markPanelSelection } from "../../../runs/queries/run-detail/model-bodies.js";
import { ModelRefusalError } from "../../../storage/sqlite/read-model/refusal-cause.js";
import { setRunViewFacts } from "../../../storage/sqlite/read-model/read-model.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { ModelFrame, ViewBody } from "../../../storage/sqlite/read-model/model-protocol.js";
import { DashboardReadModelError } from "../../../storage/sqlite/authority-errors.js";
import { decodeLaneDay } from "../../../runs/projections/run-queue-projection.js";
import type { RunId } from "../../../../rules/identity/ids.js";
import { onProjectionChange, unstampedChange } from "./stream-changes.js";
import { cursorNumber, type StreamOutbox } from "./stream-outbox.js";
import type { DashboardStreamRunPanels } from "./stream-run-panel.js";
import { changed, panelFence, pinTopics, refusedTopic, watchWorkerFacts, type OpeningBaseline, type Topic, type TopicOwners } from "./stream-model-pins.js";

type Sources = Parameters<typeof onProjectionChange>[0];
type Live = Extract<ModelFrame, { state: "live" }>;
export interface ModelStream extends Pick<DashboardReadLanes, "model" | "onModelFrame"> {
  queueFacts?(this: void): { revision: number; facts: unknown };
  runFacts?(this: void): string;
  panel?(this: void, id: RunId, body: string, signal: AbortSignal): ReturnType<DashboardStreamRunPanels["read"]>;
}

type PanelFence = ReturnType<typeof panelFence>;

export function bindModelStream(stream: ModelStream) {
  return {
    recoverPanel: modelPanelRecovery.bind(undefined, stream),
    subscribe: subscribeModelStream.bind(undefined, stream),
  };
}

function modelPanelRecovery({ model, panel, runFacts }: ModelStream,
  fenceFor: (run: RunId) => PanelFence): DashboardStreamRunPanels["read"] {
  return async (id, signal) => {
    if (model === undefined || panel === undefined || model.position().state === "degraded") throw new DashboardReadModelError();
    const key = `run-panel:${id}` as const;
    const minimum = () => fenceFor(id);
    const fence = minimum();
    const cached = fence === undefined ? undefined : model.body(key, fence);
    const onSelected = () => { markPanelSelection(signal); };
    if (cached !== undefined) {
      onSelected();
      return panel(id, cached.body, signal);
    }
    const owner = new AbortController();
    try {
      if (runFacts !== undefined) setRunViewFacts(model, runFacts());
      const body = await model.open(key, AbortSignal.any([owner.signal, signal]), undefined, { minimum, onSelected });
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
    for (const read of rows.reads) markPanelSelection(read.controller.signal);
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

function deliverFrame(sources: Sources, stream: ModelStream, frame: Live, { owners, fail }: TopicOwners): void {
  if (frame.failed?.length) {
    const refused = new Map(frame.failed.map(item => [item.key, item.cause]));
    for (const [owner, topic] of owners) {
      const cause = refusedTopic(topic, refused, frame.acknowledged);
      if (cause !== undefined) fail(owner, cause);
    }
  }
  try { deliver(sources, stream, frame, owners); }
  catch (error) { for (const owner of sources.subscribers) fail(owner, error); }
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

type OpeningHandoff = Pick<OpeningBaseline, "resumed" | "panel">;

function openingBaseline(owner: StreamOutbox, opening: OpeningHandoff, projection: Sources["projection"]): OpeningBaseline {
  const frame = owner.entries?.find(entry => entry.kind === "snapshot")?.frame;
  return { position: frame?.position ?? projection.position(), processRevision: frame?.processRevision, validUntil: frame?.validUntil, ...opening };
}

function modelUpdates(model: NonNullable<ModelStream["model"]>, stream: ModelStream, sources: Sources, { owners, fail }: TopicOwners) {
  let { generation, seq, state } = model.position();
  return (frame: ModelFrame) => {
    if (frame.state === "rebuilding") {
      state = "rebuilding";
      for (const owner of sources.subscribers) owner.rebuilding = true;
      return;
    }
    if (frame.state === "degraded") {
      state = "degraded";
      const cause = frame.cause === undefined ? undefined : new ModelRefusalError(frame.cause);
      for (const owner of sources.subscribers) fail(owner, cause);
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
  };
}

function subscribeModelStream(stream: ModelStream, sources: Sources, close: (owner: StreamOutbox) => void) {
  const { model, onModelFrame } = stream;
  if (model === undefined || onModelFrame === undefined) throw new DashboardReadModelError();
  const owners = new Map<StreamOutbox, Topic>();
  const failures = new WeakMap<StreamOutbox, DashboardReadModelError>();
  const fail = (owner: StreamOutbox, cause?: unknown) => {
    const error = new DashboardReadModelError(cause);
    failures.set(owner, error);
    owner.framed?.reject(error);
    close(owner);
  };
  const unsubscribe = onModelFrame(modelUpdates(model, stream, sources, { owners, fail }));
  const hold = modelHold(model, close);
  return {
    unsubscribe, panelFence: (run: RunId) => panelFence(owners, run), refreshWorkers: watchWorkerFacts(stream, owners, fail), hold,
    openingPanel: (run: RunId | undefined) => run === undefined ? undefined : {
      position: model.body(`run-panel:${run}`)?.seq ?? model.position().seq,
      revision: stream.queueFacts?.().revision,
    },
    connect: (owner: StreamOutbox, opening: OpeningHandoff) => {
      if (!hold(owner)) pinTopics(owner, openingBaseline(owner, opening, sources.projection), stream, { owners, fail });
      return () => {
        const failure = failures.get(owner);
        if (failure !== undefined) throw failure;
      };
    },
  };
}
