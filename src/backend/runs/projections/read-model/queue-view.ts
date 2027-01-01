import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { QueueInput } from "../../../storage/sqlite/read-model/model-protocol.js";
import type { ModelEntities } from "../../../storage/sqlite/read-model/model-entities.js";
import { hasUnresolvedWrite } from "../queue-row-actions.js";
import type { DashboardDayLane, createRunQueueProjection } from "../run-queue-projection.js";

type Projection = Parameters<typeof createRunQueueProjection>[0];
type Options = Parameters<DashboardDayLane["read"]>[1];

function validNow({ builtAt, validUntil }: NonNullable<ReturnType<ReadModel["body"]>>): boolean {
  const now = systemClock.nowMs();
  return (builtAt === undefined || builtAt <= now) && (validUntil === undefined || now < validUntil);
}

async function openQueueBody(model: ReadModel, key: `queue-day:${string}`, options: Options, queue: QueueInput) {
  const owner = new AbortController();
  const signal = options.signal === undefined ? owner.signal : AbortSignal.any([owner.signal, options.signal]);
  const deadline = setTimeout(() => owner.abort(), 10_000);
  const minimum = options.minimumSeq ?? 0;
  const openDay = model.open.bind(model);
  try {
    for (;;) {
      if (model.position().seq < minimum) await model.whenAt(minimum, signal);
      await openDay(key, signal, queue);
      const ready = model.body(key);
      if (ready !== undefined && ready.seq >= minimum && validNow(ready)) return ready;
    }
  } finally {
    clearTimeout(deadline);
    owner.abort();
  }
}

export async function readQueueDay(model: ReadModel, day: string, options: Options, input: { revision: number; facts: unknown }) {
  const key = `queue-day:${LocalDateSchema.parse(day)}${options.omitMonthCounts === true ? ":rows" : ""}` as const;
  let ready = model.body(key);
  if (options.signal?.aborted === true || ready === undefined || ready.partial === true || ready.processRevision !== input.revision
    || ready.seq < (options.minimumSeq ?? 0) || !validNow(ready)) {
    ready = await openQueueBody(model, key, options, { revision: input.revision, facts: JSON.stringify(input.facts) });
  }
  const snapshot = ready;
  return { body: snapshot.body, processRevision: snapshot.processRevision ?? null, validUntil: snapshot.validUntil, current: () => {
    const position = model.position();
    return position.state === "live" && position.generation === snapshot.generation && validNow(snapshot);
  } };
}

const days = new WeakMap<object, string>();

function partition(source: { enqueuedAt: string }): string {
  const held = days.get(source);
  if (held !== undefined) return held;
  const day = searchPartitionDay(new Date(source.enqueuedAt));
  days.set(source, day);
  return day;
}

function nativeCounts(model: ModelEntities, authority: Projection["authority"], from: string, to: string) {
  const counts = new Map<string, number>();
  const children = [];
  for (const { run: { envelope } } of model.runs.values()) {
    const day = partition(envelope);
    if (day < from || day > to) continue;
    if (envelope.parent !== undefined) children.push(envelope);
    else counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const parents = authority.queueParents(children);
  for (const child of children) {
    const parent = parents.get(child.runId);
    if (parent == null) throw new Error("queue-parent-source-unavailable");
    const day = partition(child);
    if (isQueueTopLevel({ parent })) counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return counts;
}

function dayRuns(model: ModelEntities, reader: Projection["reader"], day: string) {
  const runs = [...model.runs.values()].map(entity => entity.run);
  const selected = new Set<string>();
  for (const run of runs) if (partition(run.envelope) === day) selected.add(run.envelope.runId);
  for (const [id, row] of model.archived) if (partition(row) === day) selected.add(id);
  const rows = runs.filter(({ envelope }) => selected.has(envelope.runId)
    || (envelope.parent !== undefined && selected.has(envelope.parent.runId)));
  for (const [id, row] of model.archived) {
    if (!selected.has(id) && (row.parentId === undefined || !selected.has(row.parentId))) continue;
    const entry = reader.read(id);
    if (entry.state !== "present" || entry.run.version !== row.version) throw new Error("dashboard-model-history-run-unavailable");
    rows.push(entry.run);
  }
  return rows.sort((a, b) => a.envelope.runId.localeCompare(b.envelope.runId));
}

export function queueModelInputs(model: ModelEntities, reader: Projection["reader"], authority: Projection["authority"]) {
  const { runs, globals } = model;
  const { summaries } = reader;
  if (summaries === undefined) throw new Error("queue-model-summaries-required");
  const source: Projection["reader"] = {
    ...reader,
    summaries: { ...summaries, dayCounts: (from, to) => model.archived.size === 0
      ? nativeCounts(model, authority, from, to) : summaries.dayCounts(from, to) },
    read(id) {
      const entity = runs.get(id);
      return entity === undefined ? reader.read(id) : { state: "present", disposition: "live", run: entity.run };
    },
    dayRuns: day => dayRuns(model, reader, day),
  };
  const storedIntent = authority.writeInFlight?.bind(authority);
  const storedUnresolved = authority.writeUnresolved?.bind(authority);
  const projected: Projection["authority"] = {
    ...authority,
    listWorkerSlots: () => globals.slots,
    listWorkerPools: () => globals.pools,
    ...(model.archived.size === 0 ? {
      listRunBatches: () => globals.batches,
      getRunBatch: (id: string) => globals.batches.find(batch => batch.sessionId === id),
    } : {}),
    ...(storedIntent === undefined ? {} : {
      writeInFlight: (id: string) => runs.get(id)?.intents.some(intent => intent.status === "attempting") ?? storedIntent(id),
    }),
    ...(storedUnresolved === undefined ? {} : {
      writeUnresolved(id: string) {
        const entity = runs.get(id);
        return entity === undefined ? storedUnresolved(id) : hasUnresolvedWrite(entity.intents);
      },
    }),
    readRunResult(id) {
      const entity = runs.get(id);
      return entity === undefined ? authority.readRunResult?.(id) : entity.result;
    },
    readReplayEvent(eventId, runId) {
      const entity = runs.get(runId);
      return entity === undefined ? authority.readReplayEvent?.(eventId, runId) : entity.replayEvents.get(eventId);
    },
    listCheckpoints(workflow, item, id) {
      const entity = id === undefined ? undefined : runs.get(id);
      if (entity?.run.envelope.workflow === workflow && entity.run.envelope.itemId === item) return entity.checkpoints;
      return authority.listCheckpoints(workflow, item, id);
    },
  };
  return { reader: source, authority: projected };
}
