import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { profileProcessQuery } from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { QuitCheckSchema } from "../../../../../src/models/dashboard/application-lifecycle.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { createParkedWriteRoundTripTestWorld } from "../../../../support/helpers/backend/parked-write-round-trip-world.js";
import { shiftAuditedVersion } from "../../../../support/helpers/backend/stored-proof-edit.js";
import { stopSyntheticDatabaseWorkers } from "../../../../support/helpers/synthetic-database-admission.js";

async function endedByMarkAsFailed(world: ReturnType<typeof createParkedWriteRoundTripTestWorld>) {
  const harness = await world.roundTrip();
  const { database, kernel, profile } = harness;
  await harness.park();
  const intent = world.parkedIntent(database);
  const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  const command = world.resolutionCommand("fail-read-back", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(kernel.execute(command).state, "applied");
  await harness.resume();
  assert.equal(database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "terminal");
  stopSyntheticDatabaseWorkers({ database, path: profile.path });
  database.close();
  return { harness, commandId: command.commandId };
}

it("names the damaged run when the open workspace is asked to quit and to delete the account", async () => {
  const world = createParkedWriteRoundTripTestWorld();
  using _host = vi.spyOn(profileProcessQuery, "supported").mockReturnValue(true);
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    const { harness, commandId } = await endedByMarkAsFailed(world);
    const { clock, profile } = harness;
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
    app = await composeDashboardApplication({ lifetimeLock: profile.lifetime, admission: profile.machine, repoRoot: profile.workspace,
      isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const origin = `http://127.0.0.1:${String(app.port)}`;
    const opened = await fetch(`${origin}/api/v1/profile/state`);
    const active = PublicProfileStateSchema.parse(await opened.json());
    assert.ok(active.state === "active", JSON.stringify(active));
    const credential = opened.headers.get("x-relay-session");
    assert.ok(credential);
    const headers = { origin, "content-type": "application/json", "x-relay-session": credential };

    const erase = () => fetch(`${origin}/api/v1/profile/delete-account`, { method: "POST", headers,
      body: JSON.stringify({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch }) });
    const unresolved = await erase();
    assert.equal(unresolved.status, 409);
    const refusal = PublicProfileStateSchema.parse(await unresolved.json());
    assert.ok(refusal.state === "refused");
    assert.equal(refusal.code, "PROFILE_DELETION_SAVE_UNRESOLVED");
    assert.equal(refusal.busyCounts?.writes, 1);

    using raw = new DatabaseSync(profile.path);
    shiftAuditedVersion(raw, commandId, -1);
    const quit = await fetch(`${origin}/api/v1/application-lifecycle?quit=1`, { headers });
    const deletion = await erase();
    shiftAuditedVersion(raw, commandId, 1);

    assert.deepEqual(QuitCheckSchema.parse(await quit.json()), { unreadableWriteRunId: WRITE_FIXTURE_RUN_ID });
    const denial = PublicProfileStateSchema.parse(await deletion.json());
    assert.equal(deletion.status, 409);
    assert.ok(denial.state === "refused", JSON.stringify(denial));
    assert.equal(denial.code, "PROFILE_DELETION_SAVE_UNRESOLVED");
    assert.equal(denial.unreadableWriteRunId, WRITE_FIXTURE_RUN_ID);
  } finally {
    try {
      await app?.stop();
    } finally {
      await world.cleanup();
    }
  }
});
