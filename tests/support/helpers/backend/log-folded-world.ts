import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import { join } from "node:path";
import type { LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { TimelineRepository } from "../../../../src/models/events/timeline.js";
import { makeWorld, type DashboardWorld } from "./dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "./run-queue-projection-world.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";

const publishers = new WeakMap<DashboardWorld, (mutation: LogMutation) => void>();

/**
 * A projection timeline that folds the log files, as the dashboard's read lanes do. It reads nothing until the world it
 * belongs to is attached, and every store of that world then applies its published log rows to the files at commit.
 */
function logFold() {
  let source: TimelineRepository | undefined;
  const view: TimelineRepository = {
    withReadSnapshot: read => source === undefined ? read() : source.withReadSnapshot(read),
    append: input => { if (source === undefined) throw new Error("log-fold-unattached"); return source.append(input); },
    get: id => source?.get(id),
    page: input => source === undefined ? [] : source.page(input),
    highWaterMark: () => source === undefined ? 0 : source.highWaterMark(),
    pruneLogs: pruning => { if (source === undefined) throw new Error("log-fold-unattached"); source.pruneLogs(pruning); },
  };
  Object.freeze(view);
  const attach = (world: DashboardWorld): DashboardWorld => {
    const { installationId, profileId } = world.database.getMeta();
    if (installationId === undefined || profileId === undefined) throw new Error("log-fold-unbound-profile");
    const logs = openLogDatabases(join(world.stateRoot, "state.db"), world.stateRoot);
    const reader = openTimelineLogReader(world.stateRoot, { installationId, profileId }, 500);
    const apply = (mutation: LogMutation): void => { logs.apply([mutation]); };
    publishers.set(world, apply);
    const unbind = world.database.bindLogPublisher(apply);
    const dispose = world.dispose.bind(world);
    source = Object.freeze({ ...world.timeline, withReadSnapshot: reader.withReadSnapshot, page: reader.page, highWaterMark: reader.highWaterMark });
    return Object.assign(world, { timeline: source, dispose: async () => {
      unbind();
      reader.close();
      logs.close();
      await dispose();
    } });
  };
  return { view, attach };
}

/** `makeWorld` whose Queue projection and `timeline` read the log files that production's read lanes fold. */
export async function makeLogFoldedWorld(input?: Parameters<typeof makeWorld>[0]): Promise<DashboardWorld> {
  const fold = logFold();
  return fold.attach(await makeWorld({ ...input, timeline: fold.view }));
}

/** `createRunQueueProjectionTestWorld` over log-folded worlds; a peer connection's log rows reach the files too. */
export function createLogFoldedProjectionWorld(profileFixture?: () => Promise<BoundProfileStorageFixture>) {
  const base = createRunQueueProjectionTestWorld(profileFixture);
  async function world(...args: Parameters<typeof makeWorld>): Promise<DashboardWorld> {
    const fold = logFold();
    return fold.attach(await base.world({ ...args[0], timeline: fold.view }));
  }
  function otherConnection(w: DashboardWorld, pid = 777) {
    const publish = publishers.get(w);
    if (publish === undefined) throw new Error("log-fold-world-unknown");
    const database = AuthorityDatabase.open({ path: join(w.stateRoot, "state.db"),
      busyTimeoutMs: 500, migrationOwner: "projection-peer-fixture" }, w.clock);
    database.bindLogPublisher(publish);
    return { database, writer: createTimelineEmitter({ repository: database.authority.timelineEvents, clock: w.clock, pid }) };
  }
  function appendOther(w: DashboardWorld, event: unknown, pid = 777): void {
    const other = otherConnection(w, pid);
    try { other.writer.emit(event); } finally { other.database.close(); }
  }
  return { ...base, world, otherConnection, appendOther };
}
