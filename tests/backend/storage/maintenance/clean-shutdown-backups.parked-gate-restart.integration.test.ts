import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { composeProfileRuntime, composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { insertMeasuredSearchRun } from "../../../support/helpers/backend/cross-date-search-harness.js";
import { separationsDescriptor } from "../../../support/helpers/registered-workflows.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";

const raw = { documentNumber: "4510", timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST", searchTimeoutMs: 30_000 };
const separationInput: RunRecord["input"] = { raw, ingressSchemaHash: deriveSchemaHash(separationsDescriptor.canonicalInput, "input"),
  parsed: { schemaHash: deriveSchemaHash(separationsDescriptor.canonicalInput, "output"), protectedBindings: [{ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName", valueId: randomUUID() }],
    value: separationsDescriptor.canonicalInput.parse(raw) } };

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function restartAndResume(f: Fixture, parked: RunRecord, clock: ReturnType<typeof manualClock>, profileId: string): Promise<void> {
  const hostFacts = { primaryDisplay: null };
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    await initializeRegisteredPersonStores(f.workspace, lifetime, hostFacts, clock);
    assert.deepEqual(startupStandingForProfile(lifetime, profileId), { standing: "open" });
    assert.equal(existsSync(`${f.path}-wal`), false);
    assert.equal(existsSync(`${f.path}-shm`), false);
    const machine = acquireEntrypointAdmission(f.workspace, "shared", lifetime);
    try {
      const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts });
      try {
        const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
        assert.equal(active.state, "active");
        assert.equal(active.profileId, profileId);
        const { database } = runtime.storage.selectedContext(active.token);
        assert.deepEqual(database.authority.runs.get(parked.envelope.runId)?.lifecycle, parked.lifecycle);
      } finally { await runtime.logout.close("shutdown"); }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

it("restarts a cleanly backed-up store with a run parked at a gate", async () => {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-02T12:00:00.000Z")), hostFacts = { primaryDisplay: null };
  const { profileId } = f.admission.profileBinding;
  try {
    const initial = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission,
      credentials: boundProfileCredentials(f.admission), hostFacts, clock });
    let parked: RunRecord;
    try {
      parked = insertMeasuredSearchRun(initial.database, { authorityPath: f.path, seed: 1, enqueuedAt: clock.now().toISOString(), runInput: separationInput });
    } finally {
      try { await initial.account.close(); }
      finally { initial.database.close(); }
    }
    assert.equal(parked.lifecycle.state, "parked-gate");

    f.admission.release();
    f.machine.release();
    await backupRegisteredPeopleAtCleanShutdown(f.workspace, f.lifetime, clock);
    assert.equal(readdirSync(join(f.stateRoot, "backups", "authority"))
      .filter(name => name.endsWith(".shutdown.sqlite.manifest.json")).length, 1);
    await f.closeController();

    await restartAndResume(f, parked, clock, profileId);
  } finally { await f.close(); }
});
