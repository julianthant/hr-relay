import { expect, it, vi } from "vitest";
import { createQueueView } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { AuthoritySnapshotChangedError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { lane } from "../../../../support/helpers/backend/model-replica.js";

it.each([
  { kind: "SQLite I/O", error: Object.assign(new Error("read failed"), { code: "ERR_SQLITE_ERROR", errcode: 10 }), states: ["live", "rebuilding", "live"] },
  { kind: "snapshot movement", error: new AuthoritySnapshotChangedError(), states: ["live", "live"] },
])("recovers a composed Queue worker card after $kind without publishing partial data", async ({ error, states }) => {
  const fixture = await openBoundDatabaseFixture("queue-card-source");
  const { database, stateRoot } = fixture;
  try {
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const slot = database.withAuthorityTransaction(repos => admitFixtureSlot(repos, "person-lookup", 1, systemClock.now().toISOString()));
    const { host: { readModel }, settle, frames } = lane(database, { queueView: createQueueView(database, stateRoot) });
    settle();
    const leases = vi.spyOn(database.custody, "heldDuoLeases").mockImplementationOnce(() => { throw error; });
    const owner = new AbortController();
    const key = "queue-day:2026-09-09";
    const opened = readModel.open(key, owner.signal);
    settle();
    expect(frames.map(frame => frame.state)).toEqual(states);
    expect(leases).toHaveBeenCalledWith(slot.workerId);
    expect(JSON.parse(await opened)).toMatchObject({ d: { workerCards: [{ workerId: slot.workerId }] } });
    expect(readModel.body(key)?.partial).toBe(false);
    owner.abort();
    settle();
    leases.mockRestore();
  } finally { await fixture.close(); }
});
