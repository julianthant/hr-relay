import { startLogWriter, type LogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import type { LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { readTimelineRecords } from "../../../../src/backend/storage/events/timeline-reader.js";
import type { TimelineAppend, TimelineRepository } from "../../../../src/models/events/timeline.js";

type LogPublisherOwner = Readonly<{ bindLogPublisher(publish: (mutation: LogMutation) => void): () => void }>;
type FixtureLogOwner = { bindLogPublisher(publish: (mutation: LogMutation) => void, owner?: "writer-thread"): () => void };
type FixtureTimelineOwner = { authority: { timelineEvents: TimelineRepository } };
const fixtureQueues = new WeakMap<FixtureLogOwner, LogMutation[]>();

const appends = (mutations: readonly LogMutation[]): TimelineAppend[] =>
  mutations.flatMap(mutation => mutation.kind === "append" ? [mutation.record] : []);

export function fixtureLogPosition(database: FixtureLogOwner): number { return fixtureQueues.get(database)?.length ?? 0; }

export function readFixtureTimeline(database: FixtureTimelineOwner & FixtureLogOwner, cursor = 0, logPosition = 0): readonly TimelineAppend[] {
  const state = readTimelineRecords(database.authority.timelineEvents, cursor).records;
  const logged = appends(fixtureQueues.get(database)?.slice(logPosition) ?? []);
  const ids = new Set(logged.map(record => record.eventId));
  return [...logged, ...state.filter(record => !ids.has(record.eventId))];
}

/** State-only fixtures admit log requests into memory. A focused test can bind its own publisher in their place. */
export function bindFixtureLogQueue(database: FixtureLogOwner): void {
  const bind = database.bindLogPublisher.bind(database);
  const queue: LogMutation[] = [];
  fixtureQueues.set(database, queue);
  const enqueue = (mutation: LogMutation) => { queue.push(mutation); };
  let unbindQueue: (() => void) | undefined = bind(enqueue);
  database.bindLogPublisher = (publish, owner) => {
    unbindQueue?.();
    unbindQueue = undefined;
    const unbind = bind(mutation => { enqueue(mutation); publish(mutation); }, owner);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      unbind();
      unbindQueue = bind(enqueue);
    };
  };
}

/**
 * Captures the log rows a store hands to the log writer, in publish order, for a test that runs no log writer. Rows inside an
 * authority transaction arrive at its commit; a rolled-back transaction publishes nothing. `forward` also hands each row on,
 * such as to the log files a route reads.
 */
export function captureLogs(database: LogPublisherOwner, forward?: (mutation: LogMutation) => void) {
  const mutations: LogMutation[] = [];
  const unbind = database.bindLogPublisher(mutation => { mutations.push(mutation); forward?.(mutation); });
  const appended = (): TimelineAppend[] => appends(mutations);
  return {
    mutations,
    unbind,
    /** Dashboard debug events, as dashboard.db would receive them. */
    debug: () => appended().filter(record => record.payload.kind === "debug"),
    /** Notes, spans and timings, as timeline.db would receive them. */
    timeline: () => appended().filter(record => record.payload.kind !== "debug"),
    prunes: () => mutations.filter(mutation => mutation.kind === "prune"),
  };
}

export function bindFixtureLogFiles(database: FixtureLogOwner, { path, stateRoot, admission }: Pick<BoundProfileStorageFixture, "path" | "stateRoot" | "admission">,
  replayBuffered = false) {
  const files = openLogDatabases(path, stateRoot);
  try {
    files.reconcile(!replayBuffered);
    const reader = openTimelineLogReader(stateRoot, admission.profileBinding, 500);
    let revision = 0;
    const publish = (mutation: LogMutation) => {
      files.apply([mutation]);
      if (mutation.kind === "append" ? mutation.record.payload.kind !== "debug" : mutation.kind === "purge-runs" || mutation.timelineBefore !== undefined) revision += 1;
    };
    try {
      if (replayBuffered) {
        for (const mutation of fixtureQueues.get(database) ?? []) publish(mutation);
        files.reconcile(true);
      }
      const unbind = database.bindLogPublisher(publish);
      const logs: Pick<LogWriter, "ready" | "committedRevision" | "onTimelineCommitted"> = { ready: Promise.resolve(),
        committedRevision: () => revision, onTimelineCommitted: () => () => {} };
      const close = () => { unbind(); try { reader.close(); } finally { files.close(); } };
      return { logs, reader, publish, close, [Symbol.dispose]: close };
    } catch (error) { reader.close(); throw error; }
  } catch (error) { files.close(); throw error; }
}

export async function startFixtureLogWriter(database: FixtureLogOwner, statePath: string, root: string) {
  let fault: Error | undefined;
  const writer = startLogWriter({ statePath, root, onFault: error => { fault ??= error; } });
  const unbind = database.bindLogPublisher(writer.publish);
  const close = async () => { unbind(); await writer.close(); };
  try { await writer.ready; } catch (error) { await close(); throw error; }
  return { [Symbol.asyncDispose]: close, async finish() { await close(); if (fault !== undefined) throw fault; } };
}
