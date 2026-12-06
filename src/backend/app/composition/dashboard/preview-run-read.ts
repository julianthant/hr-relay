import { systemClock } from "../../../../rules/time/clock.js";
import { bindRunDetailReadLane, type RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";
import type { DashboardReadLanes, LaneReadContext, ReadPosition } from "../../../storage/sqlite/dashboard-read-host.js";
import { authoritySourceDatabaseIdentity } from "../../../storage/sqlite/database-identity.js";
import type { PreviewStore } from "./preview-store.js";
import { runDetailLane } from "./run-detail.js";

/** Preview requests execute the run reader in the BFF, under the same read-only snapshot as a hosted lane. */
export function bindPreviewRunRead(deps: RunDetailQueryDeps, store: PreviewStore): void {
  const { database: native, history, logs, lane, presentationTimeline, retain } = store;
  const { start } = lane;
  const source = authoritySourceDatabaseIdentity({ kind: "profile", binding: start.binding });
  let sequence = 0;
  const lanes: DashboardReadLanes = {
    ready: Promise.resolve(),
    status: () => ({ walPeakBytes: 0, checkpoints: [], restarts: 0, retryPending: false, bootMs: [] }),
    close: () => Promise.resolve(), // Preview startup owns and closes the underlying connections.
    read: async (definition, args, options) => {
      options?.signal?.throwIfAborted();
      if (definition.run === undefined) throw new Error("preview-read-lane-requires-atomic-read");
      const run = definition.run;
      return lane.withProvedSource(() => history.withAuthorityReadSnapshot(() => {
        const nowMs = systemClock.nowMs();
        const { schemaVersion, authorityGeneration } = history.getMeta();
        const { schemaCookie, changeLogSeq } = history.capturedChangeKey();
        let position: ReadPosition = { source, schemaVersion, authorityGeneration, schemaCookie, changeLogSeq,
          processRevision: options?.processFacts?.revision ?? null, timelineThrough: presentationTimeline.highWaterMark(), validUntil: null };
        const context: LaneReadContext = { start, nowMs, native, history, logs, retain,
          processFacts: options?.processFacts?.facts, snapshotAt: snapshot => { position = { ...position, ...snapshot }; } };
        const body = JSON.stringify(run(context, definition.args.parse(args)));
        return { body, position, cached: false, beginSeq: ++sequence };
      }));
    },
  };
  bindRunDetailReadLane(deps, lanes, runDetailLane);
}
