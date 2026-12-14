import { expect } from "vitest";
import { notificationView } from "../../../../src/backend/app/composition/dashboard/notification-model.js";
import { runClaim } from "../../../../src/models/run/record.js";
import type { AuthorityDatabase as Database } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { ModelFrame } from "../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import type { QueueView } from "../../../../src/backend/storage/sqlite/read-model/model-views.js";
import { createReadModel } from "../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { admitFixtureSlot } from "../../fixtures/run-lifecycle-fixtures.js";
import type { runRecordOf } from "./dashboard-harness.js";

export function lane(database: Database, options: { queueView?: QueueView; history?: Database; limit?: number; hostLimit?: number; clock?: { monotonicMs(): number } } = {}) {
  const frames: ModelFrame[] = [];
  const host = createReadModel(request => { replica.request(request); }, options.hostLimit ?? options.limit);
  const replica = createModelReplica({ database, queueView: options.queueView ?? (() => ({ value: [] })), history: options.history ?? database,
    notifications: notificationView, limit: options.limit, clock: options.clock,
    emit: frame => {
      frames.push(frame);
      host.publish(frame);
    } });
  const settle = () => {
    for (let index = 0; index < 50; index += 1) if (!replica.step()) return;
    throw new Error("fixture model did not settle");
  };
  return { frames, host, replica, settle };
}

export function claimRun(database: Database, run: ReturnType<typeof runRecordOf>, now: string) {
  const claimed = database.withAuthorityTransaction(repositories => {
    const { workerId } = admitFixtureSlot(repositories, run.envelope.workflow, 1, now);
    expect(repositories.runs.enqueue(run).state).toBe("inserted");
    return repositories.runs.claimNext({ workflow: run.envelope.workflow, workerId, now });
  });
  if (claimed.state !== "claimed") throw new Error("fixture run was not claimed");
  const claim = runClaim(claimed.run);
  if (claim === undefined) throw new Error("fixture run has no claim");
  return claim;
}

export function databaseOf(database: Database, replace: { before?: () => void; dashboard?: unknown; authority?: unknown }) {
  return new Proxy(database, { get(target, property) {
    const { before } = replace;
    if (before !== undefined && property === "withAuthorityReadSnapshot") {
      return <Result>(read: () => Result): Result => {
        before();
        return target.withAuthorityReadSnapshot(read);
      };
    }
    if (replace.dashboard !== undefined && property === "dashboard") return replace.dashboard;
    if (replace.authority !== undefined && property === "authority") return replace.authority;
    const value: unknown = Reflect.get(target, property, target);
    if (typeof value !== "function") return value;
    return (...args: unknown[]): unknown => {
      const result: unknown = Reflect.apply(value, target, args);
      return result;
    };
  } });
}
