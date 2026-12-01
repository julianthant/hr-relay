import type { LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";

type LogPublisherOwner = Readonly<{ bindLogPublisher(publish: (mutation: LogMutation) => void): () => void }>;
type FixtureLogOwner = { bindLogPublisher(publish: (mutation: LogMutation) => void, owner?: "writer-thread"): () => void };

/** State-only fixtures admit log requests into memory. A focused test can bind its own publisher in their place. */
export function bindFixtureLogQueue(database: FixtureLogOwner): void {
  const bind = database.bindLogPublisher.bind(database);
  const queue: LogMutation[] = [];
  const enqueue = (mutation: LogMutation) => { queue.push(mutation); };
  let unbindQueue: (() => void) | undefined = bind(enqueue);
  database.bindLogPublisher = (publish, owner) => {
    unbindQueue?.();
    unbindQueue = undefined;
    const unbind = bind(publish, owner);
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
  const appended = (): TimelineAppend[] => mutations.flatMap(mutation => mutation.kind === "append" ? [mutation.record] : []);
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
