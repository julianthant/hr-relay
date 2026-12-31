import { systemClock } from "../../../../rules/time/clock.js";
import { bindRunDetailReadLane } from "../../../runs/queries/run-detail/read-lane.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";
import type { DashboardReadLanes, LaneReadContext, ReadPosition } from "../../../storage/sqlite/dashboard-read-host.js";
import { authoritySourceDatabaseIdentity } from "../../../storage/sqlite/database-identity.js";
import type { SeededStore } from "./seeded-store.js";
import { provedModelStep } from "../../../storage/sqlite/read-model/model-lane.js";
import type { ModelFrame } from "../../../storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import { cancelledAnswerAudit } from "../../../runs/commands/command-kernel.js";
import { bindCancelledAnswerAudit, createRunDetailView, runDetailLane } from "./run-detail.js";

export function bindSeededRunRead(deps: RunDetailQueryDeps, store: SeededStore): void {
  bindCancelledAnswerAudit(cancelledAnswerAudit);
  const { database: native, history, logs, lane, presentationTimeline, retain } = store;
  const { start } = lane;
  const source = authoritySourceDatabaseIdentity({ kind: "profile", binding: start.binding });
  let sequence = 0;
  const lanes: DashboardReadLanes = {
    model: seededModel(store),
    ready: Promise.resolve(),
    status: () => ({ walPeakBytes: 0, checkpoints: [], restarts: 0, retryPending: false, bootMs: [] }),
    close: () => Promise.resolve(),
    read: async (definition, args, options) => {
      options?.signal?.throwIfAborted();
      if (definition.run === undefined) throw new Error("seeded-read-lane-requires-atomic-read");
      const run = definition.run;
      return lane.withProvedSource(() => history.withAuthorityReadSnapshot(() => {
        const nowMs = systemClock.nowMs();
        const { schemaVersion, authorityGeneration } = history.getMeta();
        const { schemaCookie, changeLogSeq } = history.changes.capturedChangeKey();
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

function seededModel(store: SeededStore) {
  const { database: native, history, logs, lane, retain } = store;
  const { start } = lane;
  const outbox: ModelFrame[] = [];
  let scheduled = false;
  const lifetime = new AbortController();
  const host = createReadModel(message => {
    replica.request(message);
    if (message.kind !== "model-touch") schedule();
  });
  const replica = createModelReplica({ database: native, history, emit: frame => { outbox.push(frame); },
    runView: createRunDetailView({ native, history, start, logs }) });
  function schedule() {
    if (scheduled || lifetime.signal.aborted) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (lifetime.signal.aborted) return;
      try {
        if (provedModelStep({ withProvedSource: read => lane.withProvedSource(read), step: replica.step, outbox, send: host.publish })) schedule();
      } catch (error) {
        lifetime.abort(error);
        host.publish({ state: "degraded" });
      }
    });
  }
  retain({ close() { lifetime.abort(); } });
  schedule();
  return host.readModel;
}
