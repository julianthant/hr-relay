import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { coldPreflightRecheckPort, lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { testRunContinuation, testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor as descriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

async function reopenPausedCheck() {
  const harness = await roundTrip(descriptor, undefined, descriptor);
  const { database, clock, world, kernel, profile } = harness;
  await harness.park(true);
  const intent = parkedIntent(database);
  assert.ok(intent.status === "parked");
  const check = (expectedVersion: number) => resolutionCommand("recheck-write", {
    runId, expectedVersion, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {});
  const first = database.authority.runs.get(runId);
  assert.ok(first?.lifecycle.state === "parked-write");
  const initial = check(first.version);
  assert.equal(kernel.execute(initial).state, "applied");
  clock.advanceWall(1_000);
  world.events.length = 0;
  world.probeResults.push({ state: "unknown", reason: "Still unknown", observedAt: clock.now().toISOString() });
  assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
  const latest = database.authority.runs.get(runId);
  assert.ok(latest?.lifecycle.state === "parked-write");
  assert.notDeepEqual(latest.lifecycle, first.lifecycle);
  const prior = check(latest.version);
  assert.equal(kernel.execute(prior).state, "applied");
  const activity = composeProfileActivity({ admission: profile.admission, database, clock, lifecycle: testRunService(database, clock),
    supervisor: { snapshot: () => [], stopAll: async () => [] } });
  activity.requestShutdown(profile.admission.profileBinding.profileId);
  await activity.awaitCancellation();
  const reopened = harness.restart().database;
  const active = reopened.authority.runtimeConfig.get();
  assert.ok(active);
  const { settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint } = active;
  reopened.authority.runtimeConfig.activate({ settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint, activatedAt: clock.now().toISOString() });
  const lifecycle = testRunService(reopened, clock);
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const operator = createCommandKernel({ authority: reopened, clock, ids, lifecycle, descriptors, appVersion: "0.1.0",
    configIdentity: { configSnapshotId, configFingerprint }, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors, continuation: testRunContinuation(reopened, clock) }) });
  return { reopened, operator, clock, world, check, initial, prior, latest, intent, port: coldPreflightRecheckPort(lifecycle) };
}

it("recovers a repeated UNKNOWN Check after shutdown, Resume and another held Check only with the complete prior history", async () => {
  const { reopened, operator, clock, world, check, initial, prior, latest, intent, port } = await reopenPausedCheck();
  const { runs, writeAttempts, commandAudits, timelineEvents } = reopened.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.origin === "shutdown");
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.writeAttemptId, intent.currentAttemptId);
  const priorAudit = commandAudits.findByCommand(prior.commandId);
  assert.ok(priorAudit);
  const edit = (type: "resume" | "rename", expectedVersion: number) => operator.execute({
    family: "run", type, commandId: randomUUID(), target: { runId, expectedVersion },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    ...(type === "rename" ? { payload: { displayName: "Reviewed check" } } : {}),
  });
  const resume = edit("resume", paused.version);
  assert.equal(resume.state, "applied");
  const resumed = runs.get(runId);
  assert.ok(resumed && !resumed.pause);
  port.restoreColdPreflightRechecks([resumed], descriptor.id);
  const restored = runs.get(runId);
  assert.ok(restored?.lifecycle.state === "parked-write");
  assert.deepEqual(restored.lifecycle, latest.lifecycle);
  const rename = edit("rename", restored.version);
  assert.equal(rename.state, "applied");
  const again = check(restored.version + 1);
  assert.equal(operator.execute(again).state, "applied");
  const queued = runs.get(runId);
  const pending = parkedIntent(reopened);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(pending.status, "parked");
  assert.ok(pending.recheck);
  const audit = commandAudits.findByCommand(again.commandId);
  const timeline = timelineEvents.page({ runId });
  assert.ok(audit);
  assert.equal(timeline.filter(event => event.payload.kind === "write-parked").length, 2);
  const transaction = reopened.withAuthorityTransaction.bind(reopened);
  const hiddenAudits = new Map<string, string>([
    ["pause", paused.pause.commandId],
    ["resume", lifecycleCommandId("operator-resume", resume.commandId)],
    ["rename", lifecycleCommandId("operator-rename", rename.commandId)],
    ["transition", lifecycleCommandId("write-recheck", prior.commandId)],
    ["restore", lifecycleCommandId("held-write-recheck", { runId, version: resumed.version })],
  ]);
  const resumeAudit = commandAudits.findByCommand(resume.commandId);
  assert.ok(resumeAudit?.result.state === "applied");
  for (const fault of ["missing", "stale", "shared", ...hiddenAudits.keys()]) {
    const hidden = hiddenAudits.get(fault);
    const intercept = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
        ...repositories,
        commands: { ...repositories.commands, listRunWriteAnswers: id => {
          const answers = repositories.commands.listRunWriteAnswers(id);
          return fault === "shared" ? [...answers, ...answers.filter(answer => answer.commandId === prior.commandId)] : answers;
        } },
        commandAudits: { ...repositories.commandAudits, get: id => {
          if (id === priorAudit.auditId && fault === "missing") return undefined;
          if (id === priorAudit.auditId && fault === "stale") return repositories.commandAudits.findByCommand(initial.commandId);
          return repositories.commandAudits.get(id);
        } },
        lifecycleJournal: { ...repositories.lifecycleJournal, findAuditByCommand: id => id === hidden ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
      })));
    try {
      port.restoreColdPreflightRechecks([queued], descriptor.id);
      assert.deepEqual(runs.get(runId), queued, fault);
      assert.deepEqual(parkedIntent(reopened), pending, fault);
    } finally {
      intercept.mockRestore();
    }
  }
  port.restoreColdPreflightRechecks([queued], descriptor.id);
  const final = runs.get(runId);
  assert.ok(final);
  assert.deepEqual(final.lifecycle, latest.lifecycle);
  assert.equal(final.version, queued.version + 1);
  assert.equal(final.displayName, "Reviewed check");
  assert.equal(final.claimGeneration, latest.claimGeneration);
  const retained = parkedIntent(reopened);
  assert.ok(retained.status === "parked" && retained.recheck === undefined);
  assert.equal(retained.currentAttemptId, intent.currentAttemptId);
  const repeat = check(final.version);
  assert.equal(operator.execute(repeat).state, "applied");
  const repeated = runs.get(runId);
  assert.ok(repeated?.lifecycle.state === "queued");
  port.restoreColdPreflightRechecks([repeated], descriptor.id);
  assert.deepEqual(runs.get(runId)?.lifecycle, latest.lifecycle);
  assert.deepEqual(commandAudits.findByCommand(resume.commandId), resumeAudit);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(prior.commandId), priorAudit);
  assert.deepEqual(commandAudits.findByCommand(again.commandId), audit);
  assert.deepEqual(timelineEvents.page({ runId }), timeline);
  assert.deepEqual(world.events, ["probe"]);
});
