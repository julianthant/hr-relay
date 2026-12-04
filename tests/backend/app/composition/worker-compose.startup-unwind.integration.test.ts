import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { composeWorkerRuntime } from "../../../../src/backend/app/composition/worker-compose.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import * as credentialStores from "../../../../src/backend/storage/configuration/credential-store.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createWorkerCompositionTestWorld } from "../../../support/helpers/backend/worker-composition-world.js";
import { happySessionHarness } from "../../../support/helpers/phase1f-executor-harness.js";

it.each([
  { name: "closes the database and releases admission", closeFails: false },
  { name: "reports uncertain custody and holds admission when closure fails", closeFails: true },
])("$name after a launched worker's publisher bind fails", async ({ closeFails }) => {
  const world = createWorkerCompositionTestWorld();
  const clock = manualClock(new Date(world.NOW));
  const closeFailure = new Error("synthetic database close failure");
  let issued: RuntimeAdmission | undefined;
  let opened: AuthorityDatabase | undefined;
  let closeAttempts = 0;
  const createStore = credentialStores.createCredentialStore;
  const store = vi.spyOn(credentialStores, "createCredentialStore").mockImplementation(options => {
    issued = options.admission;
    return createStore(options);
  });
  try {
    const { repoRoot, stateRoot } = await world.repoRootWithState();
    const input = world.composeInput({ repoRoot, clock, sessions: happySessionHarness(), poolIndex: world.POOL_INDEX_1 });
    const slot = world.reopen(stateRoot, clock).authority.workerSlots.active(WORKFLOW_ID)
      .find(candidate => candidate.poolIndex === world.POOL_INDEX_1);
    const registry = input.admission.readProfileRegistry();
    assert.ok(slot && registry.activeProfileId);
    const rejection = await composeWorkerRuntime({
      ...input,
      args: [...input.args, "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal),
        "--launch-command-id", randomUUID(), "--profile-id", registry.activeProfileId,
        "--session-generation", String(registry.sessionGeneration)],
      openDatabase: (options, openClock) => {
        assert.ok(issued);
        opened = AuthorityDatabase.open(issued, options, openClock, undefined, undefined, undefined,
          createStore({ admission: issued, stateRoot }));
        opened.bindLogPublisher(() => undefined);
        return opened;
      },
      closeDatabase: database => {
        assert.equal(database, opened);
        closeAttempts++;
        if (closeFails) throw closeFailure;
        database.close();
      },
    }).then(() => assert.fail("worker startup must reject"), (error: unknown) => error);

    assert.equal(closeAttempts, 1, "worker startup must unwind the opened database");
    const database = opened, admission = issued;
    assert.ok(database && admission);
    if (closeFails) {
      assert.ok(rejection instanceof RuntimeCustodyUncertainError);
      assert.equal(rejection.code, "RUNTIME_CUSTODY_UNCERTAIN");
      assert.ok(rejection.errors.includes(closeFailure));
      database.getMeta();
      admission.assertLive();
    } else {
      assert.ok(rejection instanceof Error);
      assert.equal(rejection.message, "log-publisher-already-bound");
      assert.throws(() => database.getMeta(), /authority database is closed/u);
      assert.throws(() => admission.assertLive(), /released/u);
    }
    input.lifetimeLock.assertHeld();
  } finally {
    store.mockRestore();
    opened?.close();
    issued?.release();
    await world.cleanup();
  }
});
