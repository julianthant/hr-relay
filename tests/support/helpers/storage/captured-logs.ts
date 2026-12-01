import type { LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";

type LogPublisherOwner = Readonly<{ bindLogPublisher(publish: (mutation: LogMutation) => void): () => void }>;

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
