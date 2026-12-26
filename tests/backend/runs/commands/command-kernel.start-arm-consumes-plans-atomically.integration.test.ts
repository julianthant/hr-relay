import { AuthorityWriterBusyError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { captureBuildId, computeBuildId, currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import { replay } from "../../../../src/backend/runs/commands/command-replay.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../../support/helpers/backend/command-kernel-harness.js";
import assert from "node:assert/strict";
import fs, { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { deriveItemId } from "../../../../src/rules/identity/identifiers.js";
import { appliedRunIds, singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { HASH_A, HASH_B, NOW, UUID_4, UUID_7 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { roots, openDatabases, profiles, rejectActiveDescriptor, supersedeDescriptor, parallelDescriptor, createHarness, createPlan, startCommand, applyCurrentSettings } = createCommandKernelTestWorld(profileFixtures.create);


afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  for (const profile of profiles.splice(0)) await profile.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function interruptedStart(site: "enqueue" | "listByItem", failure: Error, failAudit = false) {
  let armed = false;
  const auditFailure = new Error("injected audit failure");
  const harness = await createHarness(repositories => ({
    ...repositories,
    runs: {
      ...repositories.runs,
      [site]: (input: unknown) => {
        if (armed) throw failure;
        return repositories.runs[site](input);
      },
    },
    commandAudits: {
      ...repositories.commandAudits,
      insert: (input: unknown) => {
        if (armed && failAudit) throw auditFailure;
        return repositories.commandAudits.insert(input);
      },
    },
  }));
  const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
  const command = startCommand(plan);
  const generationBefore = harness.database.getMeta().authorityGeneration;
  armed = true;
  assert.throws(() => harness.kernel.execute(command), (error: unknown) => {
    if (!failAudit) return error === failure;
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure, auditFailure]);
    return true;
  });
  armed = false;
  return { harness, plan, command, generationBefore };
}

describe("start arm consumes plans atomically", () => {
  it("refuses a missing plan, a plan for another workflow, and a drifted descriptor", async () => {
    const descriptors = [rejectActiveDescriptor, parallelDescriptor];
    const harness = await createHarness(undefined, { descriptors });
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);

    const missing = startCommand(plan);
    const missingResult = await harness.kernel.executeStart({ ...missing, target: { ...missing.target, startPlanId: UUID_7 } });
    assert.ok(missingResult.state === "rejected", JSON.stringify(missingResult));
    assert.equal(missingResult.code, "target-not-found");

    const wrongWorkflow = startCommand(plan);
    const mismatch = await harness.kernel.executeStart({ ...wrongWorkflow, target: { ...wrongWorkflow.target, workflowId: parallelDescriptor.id } });
    assert.ok(mismatch.state === "rejected", JSON.stringify(mismatch));
    assert.equal(mismatch.code, "invalid-state");

    descriptors[0] = { ...rejectActiveDescriptor, contractFingerprint: FingerprintSchema.parse(HASH_B) };
    const drifted = await harness.kernel.executeStart(startCommand(plan));
    assert.ok(drifted.state === "rejected", JSON.stringify(drifted));
    assert.equal(drifted.code, "schema-mismatch");

    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), []);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(parallelDescriptor.id), []);
    assert.deepEqual(harness.database.authority.runSessions.list(), []);
  });

  it("requires a restart before consuming a plan or enqueueing from a stale build", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
    const command = startCommand(plan);
    const runningBuildId = captureBuildId({});
    const repoRoot = resolve(import.meta.dirname, "../../../..");
    const workerSource = resolve(repoRoot, "src/cli.ts");
    const read = fs.readFileSync;
    const sourceChange = vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => {
      const bytes = read(path, options);
      return path === workerSource && Buffer.isBuffer(bytes) ? Buffer.concat([bytes, Buffer.from("\n// Synthetic update\n")]) : bytes;
    });
    syncBuiltinESMExports();
    try {
      assert.notEqual(computeBuildId(repoRoot), runningBuildId);
      const result = await harness.kernel.executeStart(command);
      assert.equal(result.state, "rejected");
      assert.equal(result.code, "RUN_START_RESTART_REQUIRED");
      assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
      assert.deepEqual(harness.database.authority.runSessions.listByWorkflow(plan.workflowId), []);
      assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), []);
    } finally {
      sourceChange.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("requires renewed review for a start plan made before settings activation", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
    applyCurrentSettings(harness);

    const refused = harness.kernel.execute(startCommand(plan));
    assert.equal(refused.state, "rejected");
    if (refused.state === "rejected") assert.equal(refused.code, "replan-required");
    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), []);
  });

  it("consumes the plan and enqueues every accepted run in one applied command", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000", "10800001"]);
    assert.equal(plan.planned.length, 2);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), [], "saving a request creates no runs");
    assert.deepEqual(harness.database.authority.runSessions.list(), [], "saving a request creates no batch");

    const result = harness.kernel.execute(startCommand(plan));
    assert.equal(result.state, "applied");
    if (result.state !== "applied") return;
    assert.equal(result.affectedTargets.length, 3);
    const runIds = appliedRunIds(result);
    assert.equal(runIds.length, plan.planned.length);

    const consumed = harness.database.authority.startPlans.get(plan.startPlanId);
    assert.ok(consumed?.consumedBy !== undefined);
    assert.equal(consumed.consumedBy.commandId, result.commandId);
    assert.equal(consumed.version, plan.version + 1);
    for (const [index, planned] of plan.planned.entries()) {
      const runId = runIds[index];
      assert.ok(runId !== undefined);
      const run = harness.database.authority.runs.get(runId);
      assert.ok(run !== undefined, runId);
      assert.equal(run.lifecycle.state, "queued");
      assert.deepEqual(run.input.raw, planned.rawInput);
      assert.deepEqual(run.input.parsed, planned.input);
      assert.equal(run.input.ingressSchemaHash, plan.ingressSchemaHash);
      assert.equal(run.envelope.contractFingerprint, plan.descriptorFingerprint);
    }
    const audit = harness.database.authority.commandAudits.findByCommand(result.commandId);
    assert.ok(audit !== undefined);
    assert.equal(audit.result.state, "applied");
    assert.equal(audit.versionChanges[0].before, plan.version);
    assert.equal(audit.versionChanges[0].after, plan.version + 1);
  });

  it("the fan-out is ONE durable session, written before its first member, and membership is the run rows", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000", "10800001"]);
    const result = harness.kernel.execute(startCommand(plan));
    assert.equal(result.state, "applied");
    const runIds = appliedRunIds(result);

    const sessionIds = new Set(runIds.map((runId) => harness.database.authority.runs.get(runId)?.sessionId));
    assert.equal(sessionIds.size, 1, "both runs carry the same session id");
    const [sessionId] = [...sessionIds];
    assert.ok(sessionId !== undefined);
    const session = harness.database.authority.runSessions.get(sessionId);
    assert.ok(session !== undefined);
    assert.equal(session.workflow, plan.workflowId);
    assert.deepEqual(session.origin, { kind: "start-plan", startPlanId: plan.startPlanId, actorId: "local-operator" });
    assert.equal(session.startedAt, NOW);
    assert.equal("runIds" in session, false);
    assert.deepEqual(
      harness.database.authority.runs.listBySession(sessionId).map((run) => run.envelope.runId).sort(),
      [...runIds].sort(),
    );
    assert.deepEqual(harness.database.authority.runSessions.listByWorkflow(plan.workflowId).map((row) => row.sessionId), [sessionId]);
  });

  it("leaves the command admitted when a run insert crashes, then applies that request", async () => {
    const { harness, plan, command, generationBefore } = await interruptedStart("enqueue", new Error("injected run-insert crash"), true);
    const stored = harness.database.authority.startPlans.get(plan.startPlanId);
    assert.equal(stored?.consumedBy, undefined);
    assert.equal(stored?.version, plan.version);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), []);
    assert.equal(harness.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(harness.database.authority.commands.get(command.commandId)?.commandId, command.commandId);
    assert.equal(harness.database.authority.commandAudits.findByCommand(command.commandId), undefined);
    assert.equal(harness.database.getMeta().authorityGeneration, generationBefore + 1);
    assert.throws(() => replay({}, harness.database.authority, CommandRequestSchema.parse(command), NOW), /journaled but has no recorded outcome/);

    const retried = harness.kernel.execute(command);
    assert.equal(retried.state, "applied");
  });

  it("creates zero runs when the active-run authority lookup fails", async () => {
    const { harness, plan, command, generationBefore } = await interruptedStart("listByItem", new Error("injected active-run lookup failure"), true);
    assert.deepEqual(harness.database.authority.runs.listByWorkflow(plan.workflowId), []);
    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(harness.database.authority.commands.get(command.commandId)?.commandId, command.commandId);
    assert.equal(harness.database.authority.commandAudits.findByCommand(command.commandId), undefined);
    assert.equal(harness.database.getMeta().authorityGeneration, generationBefore + 1);
    assert.equal(harness.kernel.execute(command).state, "applied");
  });

  it.each(["enqueue", "listByItem"] as const)("records one failed Start after %s rolls back and accepts a new command for the plan", async site => {
    const { harness, plan, command } = await interruptedStart(site, new Error("injected Start failure"));
    const { authority } = harness.database;
    const audit = authority.commandAudits.findByCommand(command.commandId);
    assert.ok(audit?.result.state === "rejected");
    assert.equal(audit.result.code, "RUN_START_FAILED");
    assert.deepEqual(harness.kernel.execute(command), audit.result);
    assert.deepEqual(authority.commands.listStarts("refused"), [command]);
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), []);
    assert.deepEqual(authority.runSessions.listByWorkflow(plan.workflowId), []);
    assert.deepEqual(authority.startPlans.get(plan.startPlanId), plan);
    assert.equal(harness.kernel.execute(startCommand(plan)).state, "applied");
    assert.deepEqual(harness.kernel.execute(command), audit.result);
    assert.equal(authority.runs.listByWorkflow(plan.workflowId).length, 1);
  });

  it.each([
    new AuthorityWriterBusyError({ cause: new Error("writer held") }),
    Object.assign(new Error("busy snapshot"), { errcode: 517 }),
    new Error("storage failed", { cause: Object.assign(new Error("table locked"), { errcode: 6 }) }),
  ])("keeps the same Start retryable after temporary contention %s", async failure => {
    const { harness, command, plan } = await interruptedStart("enqueue", failure);
    const { authority } = harness.database;
    assert.equal(authority.commandAudits.findByCommand(command.commandId), undefined);
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), []);
    assert.equal(harness.kernel.execute(command).state, "applied");
    assert.equal(harness.kernel.execute(command).state, "already-applied");
    assert.equal(authority.runs.listByWorkflow(plan.workflowId).length, 1);
  });

  it("conflicts on a stale confirmation revision without consuming the plan", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
    const command = { ...startCommand(plan), target: { ...startCommand(plan).target, expectedVersion: plan.version + 5 } };
    const result = harness.kernel.execute(command);
    assert.equal(result.state, "conflict");
    if (result.state !== "conflict") return;
    assert.equal(result.currentVersion, plan.version);
    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(harness.database.authority.commands.get(command.commandId)?.commandId, command.commandId);
    assert.equal(harness.database.authority.commandAudits.findByCommand(command.commandId)?.result.state, "conflict");
  });

  it("rejects binding drift as schema-mismatch and an expired plan with its typed code", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
    const base = startCommand(plan);
    const drifted = { ...base, payload: { ...base.payload, inputFingerprint: HASH_A } };
    const driftResult = harness.kernel.execute(drifted);
    assert.equal(driftResult.state, "rejected");
    if (driftResult.state === "rejected") assert.equal(driftResult.code, "schema-mismatch");
    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);

    harness.clock.advanceWall(3_600_000);
    const expired = harness.kernel.execute(startCommand(plan));
    assert.equal(expired.state, "rejected");
    if (expired.state === "rejected") {
      assert.equal(expired.code, "RUN_START_PLAN_EXPIRED");
      assert.match(expired.message, /expired/);
    }
  });

  it("refuses the whole command under reject-active when an active run appeared after planning", async () => {
    const harness = await createHarness();
    const plan = createPlan(harness, rejectActiveDescriptor, ["10800000", "10800001"]);
    const itemId = deriveItemId("kernel-reject", "eid:10800001");
    const conflicting = {
      envelope: {
        runId: UUID_7,
        workflow: "kernel-reject",
        itemId,
        traceId: "kr-170000-7777",
        descriptorVersion: 1,
        contractFingerprint: plan.descriptorFingerprint, buildId: currentBuildId(),
        resolvedInstance: { ucpath: "prod" },
        configFingerprint: plan.configFingerprint,
        configSnapshotId: UUID_4,
        shape: "single",
        priority: "bulk",
        dryRun: false,
        attempt: 1,
        enqueuedAt: NOW,
      },
      input: {
        raw: plan.planned[1].rawInput,
        parsed: plan.planned[1].input,
        ingressSchemaHash: plan.ingressSchemaHash,
      },
      lifecycle: { state: "queued" },
      claimGeneration: 0,
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    };
    assert.equal(harness.database.authority.runs.enqueue(conflicting).state, "inserted");

    const command = startCommand(plan);
    const result = harness.kernel.execute(command);
    assert.equal(result.state, "rejected");
    if (result.state === "rejected") {
      assert.equal(result.code, "policy-refused");
      assert.equal(result.message, "Entry 2 is already running, so nothing started");
    }

    assert.equal(harness.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0);

    assert.deepEqual(
      harness.database.authority.runs.listByWorkflow(plan.workflowId).map((run) => run.envelope.runId),
      [UUID_7],
    );
    assert.equal(harness.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(harness.database.authority.commands.get(command.commandId)?.commandId, command.commandId);
    assert.equal(harness.database.authority.commandAudits.findByCommand(command.commandId)?.result.state, "rejected");
  });

  it("supersede-active terminalizes the exact active run and creates the replacement atomically", async () => {
    const harness = await createHarness();
    const first = createPlan(harness, supersedeDescriptor, ["10800000"]);
    const firstResult = harness.kernel.execute(startCommand(first));
    assert.equal(firstResult.state, "applied");
    const activeRunId = singleAppliedRunId(firstResult);

    const second = createPlan(harness, supersedeDescriptor, ["10800000"]);
    const result = harness.kernel.execute(startCommand(second));
    assert.equal(result.state, "applied");
    const replacementId = appliedRunIds(result).at(-1);
    assert.ok(replacementId !== undefined);

    const superseded = harness.database.authority.runs.get(activeRunId);
    assert.equal(superseded?.lifecycle.state, "terminal");
    if (superseded?.lifecycle.state === "terminal") {
      assert.equal(superseded.lifecycle.outcome, "superseded");
    }
    const replacement = harness.database.authority.runs.get(replacementId);
    assert.equal(replacement?.lifecycle.state, "queued");
  });

  it("allow-parallel enqueues beside an active run for the same item", async () => {
    const harness = await createHarness();
    const first = createPlan(harness, parallelDescriptor, ["10800000"]);
    const firstResult = harness.kernel.execute(startCommand(first));
    assert.equal(firstResult.state, "applied");
    const second = createPlan(harness, parallelDescriptor, ["10800000"]);
    const secondResult = harness.kernel.execute(startCommand(second));
    assert.equal(secondResult.state, "applied");
    const firstRun = harness.database.authority.runs.get(singleAppliedRunId(firstResult));
    const secondRun = harness.database.authority.runs.get(singleAppliedRunId(secondResult));
    assert.equal(firstRun?.lifecycle.state, "queued");
    assert.equal(secondRun?.lifecycle.state, "queued");
  });
});
