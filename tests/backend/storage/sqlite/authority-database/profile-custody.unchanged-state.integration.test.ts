import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { AuthorityDatabase, openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";

const WORKFLOW = "person-lookup";
const clock = manualClock(new Date("2026-12-08T08:00:00.000Z"));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function open() {
  const fixture = await openBoundDatabaseFixture("custody-unchanged-state", clock);
  cleanups.push(() => fixture.close());
  return fixture;
}

function allocateSlot(database: AuthorityDatabase, poolIndex: number): string {
  return database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
    const now = clock.now().toISOString(), pool = workerPools.get(WORKFLOW);
    assert.equal(workerPools.plan({ workflow: WORKFLOW, desiredWorkers: poolIndex, expectedVersion: pool?.version ?? 0, requestedBy: "local-operator", now }).state, "applied");
    return workerSlots.allocate({ workflow: WORKFLOW, poolIndex, now }).workerId;
  });
}

const slotIds = (database: AuthorityDatabase) => database.custody.readProfileResourceCustody().slots.map(slot => slot.workerId).sort();

it("hands back the same custody reading while the database is unchanged", async () => {
  const { database } = await open();
  const first = database.custody.readProfileResourceCustody();
  assert.equal(database.custody.readProfileResourceCustody(), first);
  assert.equal(Object.isFrozen(first.runs) && Object.isFrozen(first.slots) && Object.isFrozen(first.artifactReferences), true);
});

it("reads the custody again after this connection commits a change", async () => {
  const { database } = await open();
  const before = database.custody.readProfileResourceCustody();
  assert.deepEqual(before.slots, []);
  const workerId = allocateSlot(database, 1);
  const after = database.custody.readProfileResourceCustody();
  assert.notEqual(after, before);
  assert.deepEqual(after.slots.map(slot => slot.workerId), [workerId]);
});

it("reads the custody again after another connection commits a change", async () => {
  const { database, path } = await open();
  assert.deepEqual(slotIds(database), []);
  const peer = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "custody-unchanged-state-peer" }, { clock });
  cleanups.push(() => { peer.close(); });
  const workerId = allocateSlot(peer, 1);
  assert.deepEqual(slotIds(database), [workerId]);
});

it("reads uncommitted changes inside a write transaction and forgets them when it rolls back", async () => {
  const { database } = await open();
  const committed = allocateSlot(database, 1);
  assert.deepEqual(slotIds(database), [committed]);
  assert.throws(() => database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
    const now = clock.now().toISOString(), pool = workerPools.get(WORKFLOW);
    assert.equal(workerPools.plan({ workflow: WORKFLOW, desiredWorkers: 2, expectedVersion: pool?.version ?? 0, requestedBy: "local-operator", now }).state, "applied");
    const uncommitted = workerSlots.allocate({ workflow: WORKFLOW, poolIndex: 2, now }).workerId;
    assert.deepEqual(slotIds(database), [committed, uncommitted].sort());
    throw new Error("roll back the slot");
  }), /roll back the slot/u);
  assert.deepEqual(slotIds(database), [committed]);
});
