import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterEach, describe, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { lifecycleCommandId, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createResumeCommandResultQuery } from "../../../../src/backend/runs/queries/resume-command-result.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api.js";
import { registerCommandsRoutes } from "../../../../src/backend/transports/http/routes/commands.js";
import { operatorMutationIngressGuard } from "../../../../src/backend/transports/http/routes/operator-mutation-ingress.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { deriveBulkChildCommand } from "../../../../src/rules/commands/command-groups.js";
import { stopPauseCommandId } from "../../../../src/rules/commands/lifecycle-command-id.js";
import { BulkRunCommandRequestSchema, CommandRequestSchema, deriveBulkRunCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { checkedCommandResult } from "../../../../src/dashboard/client/commands/shared-commands.js";
import { createAssistantReferenceTable } from "../../../../src/backend/assistant/references.js";
import { assistantProposalParts } from "../../../../src/backend/assistant/typed-proposals.js";
import type { AssistantToolContext } from "../../../../src/backend/assistant/plugins/plugin.js";
import { AssistantAcceptedTurnSchema } from "../../../../src/models/dashboard/assistant.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../../support/helpers/assistant-typed-proposals.js";
import { deriveItemId } from "../../../../src/rules/identity/identifiers.js";
import { EidSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { childMixedPolicyModules, childMixedPolicyRoot, childWaitModules } from "../../../support/fixtures/child-execution-workflows.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { Plan1CanonicalInput, Plan1Input, plan1Stores, plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

const manualRetry = childWaitModules("manual");
const retryRoot = compileWorkflow(defineWorkflow({
  id: "fixture-batch-manual-resume", version: 1, code: "fbm", label: "Synthetic batch", icon: "Search", category: "operations",
  input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid", surface: { shape: "single" },
  enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: input => input.emplId }, presentation: { title: () => "Synthetic batch" },
  scenarios: ["fixture-plan1/happy"], role: defineWorkflowRole({ kind: "standalone" }),
  steps: ({ delegate, result }) => {
    const members = delegate({ id: "members", edgeId: "members", cardinality: "many", await: "terminal", join: "all",
      target: { id: manualRetry.middle.descriptor.id, input: Plan1Input, result: Plan1Input },
      policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } },
    [], { bind: ({ input }) => [input, { ...input, emplId: EidSchema.parse("10800001"), mode: "ok" as const }],
      deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "members", label: "Members" }, [members]]], result: result(Plan1Input, [], ({ input }) => input) };
  },
}));
const retryWorld = createDelegationExecutionWorld({ root: retryRoot, modules: [...manualRetry.modules, retryRoot] });
afterEach(retryWorld.cleanup);

async function delegatedBatch() {
  const h = await world.executorHarness({ descriptor: childMixedPolicyRoot.descriptor, stores: plan1Stores });
  const { database, path } = h.authority;
  const execution = canonicalChildExecution(h.deps, database, path,
    id => childMixedPolicyModules.find(module => module.descriptor.id === id)?.descriptor);
  const root = execution.start(childMixedPolicyRoot.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
  const delegated = await execution.step(root, world.SIGNAL);
  assert.equal(delegated.outcome.state, "yielded-delegation");
  const rootId = root.envelope.runId;
  const children = database.authority.runs.listChildren(rootId);
  const cascadeId = children.find(child => child.envelope.parent?.edgeId === "cascade")?.envelope.runId;
  const independentId = children.find(child => child.envelope.parent?.edgeId === "independent")?.envelope.runId;
  assert.ok(cascadeId !== undefined && independentId !== undefined);
  const run = (runId: string) => {
    const record = database.authority.runs.get(runId);
    assert.ok(record);
    return record;
  };
  const pause = (runId: string, commandId: string) =>
    requireLifecycleApplied(execution.lifecycle.pause({ commandId, runId, expectedVersion: run(runId).version }));
  const stopPause = (runIds: readonly string[], stopId = randomUUID()) => {
    for (const runId of runIds) pause(runId, stopPauseCommandId(rootRunId => lifecycleCommandId("shutdown-pause", { stopId, runId: rootRunId }), run(runId), id => database.authority.runs.get(id)));
  };
  const pauseAll = () => {
    const runtime = database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const targets = database.authority.runs.listNonTerminal().map(record => ({ runId: record.envelope.runId, expectedVersion: record.version }));
    const result = execution.kernel.execute({ commandId: randomUUID(), family: "application", type: "pause-all", requestedBy: "local-operator", source: "dashboard",
      requestedAt: NOW, target: { runtimeGeneration: runtime.generation }, payload: { targets } });
    assert.equal(result.state, "applied", JSON.stringify(result));
  };
  const operator = (type: "pause" | "resume", runId: string) => {
    const result = execution.kernel.execute({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "run", type, target: { runId, expectedVersion: run(runId).version } });
    assert.equal(result.state, "applied", JSON.stringify(result));
    return result;
  };
  const step = async () => {
    const stepped = await execution.step(root, world.SIGNAL);
    assert.equal(stepped.outcome.state, "done", stepped.run.envelope.runId);
    return stepped.run.envelope.runId;
  };
  const claimNext = () => {
    const runtime = database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const claimed = execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: root.envelope.workflow, workerId: delegated.claim.workerId,
      runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
        settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
    assert.ok(claimed.state === "applied", JSON.stringify(claimed));
    return claimed.run;
  };
  return { rootId, cascadeId, independentId, run, pause, stopPause, pauseAll, operator, step, claimNext, workerId: delegated.claim.workerId,
    lifecycle: execution.lifecycle, runs: database.authority.runs, commands: database.authority.commands, kernel: execution.kernel, database };
}

async function nestedBatch() {
  const f = await retryWorld.fixture(plan1TransientFailureStores(() => {}), "fail");
  const { database, execution, run: root } = f;
  const rootId = root.envelope.runId;
  const run = (runId: string) => {
    const current = database.authority.runs.get(runId);
    assert.ok(current);
    return current;
  };
  const stopId = randomUUID();
  const pause = (runId: string) => requireLifecycleApplied(execution.lifecycle.pause({
    commandId: stopPauseCommandId(rootRunId => lifecycleCommandId("shutdown-pause", { stopId, runId: rootRunId }), run(runId), id => database.authority.runs.get(id)),
    runId, expectedVersion: run(runId).version,
  }));
  const operator = (type: "retry" | "resume", runId: string) => execution.kernel.execute({
    commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "run", type, target: { runId, expectedVersion: run(runId).version },
  });
  const step = () => execution.step(root, retryWorld.SIGNAL);
  assert.equal((await step()).outcome.state, "yielded-delegation");
  const members = database.authority.runs.listChildren(rootId);
  const retryOwner = members.find(member => member.envelope.itemId === deriveItemId(manualRetry.middle.descriptor.id, "10800000"));
  const sibling = members.find(member => member.envelope.itemId === deriveItemId(manualRetry.middle.descriptor.id, "10800001"));
  assert.ok(retryOwner && sibling);
  const retryOwnerId = retryOwner.envelope.runId, siblingId = sibling.envelope.runId;
  pause(siblingId);
  const delegated = await step();
  assert.equal(delegated.run.envelope.runId, retryOwnerId);
  assert.equal(delegated.outcome.state, "yielded-delegation");
  return { ...f, root, rootId, run, pause, operator, step, retryOwnerId, siblingId };
}

describe("Resume on a batch root clears its delegated children's restart pauses", () => {
  it("one Resume after a restart makes the shutdown-paused child claimable", async () => {
    const batch = await delegatedBatch();
    batch.stopPause([batch.rootId, batch.cascadeId, batch.independentId]);
    assert.equal(batch.run(batch.cascadeId).pause?.state, "paused");

    batch.operator("resume", batch.rootId);

    for (const runId of [batch.rootId, batch.cascadeId, batch.independentId]) {
      assert.equal(batch.run(runId).pause, undefined, runId);
    }
    assert.equal(batch.run(batch.cascadeId).lifecycle.state, "queued");
    const claimed = [await batch.step(), await batch.step(), await batch.step()];
    assert.deepEqual(new Set(claimed), new Set([batch.rootId, batch.cascadeId, batch.independentId]));
    assert.ok(claimed.indexOf(batch.independentId) < claimed.indexOf(batch.rootId));
  });

  it("serves Resume evidence naming exactly the runs one batch Resume changed", async () => {
    const batch = await delegatedBatch();
    batch.operator("pause", batch.independentId);
    batch.stopPause([batch.rootId, batch.cascadeId]);
    const before = new Map([batch.rootId, batch.cascadeId].map(runId => [runId, batch.run(runId).version]));
    const command = (type: "pause" | "resume", runId: string) => {
      const commandId = randomUUID();
      const result = batch.kernel.execute({ commandId, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
        family: "run", type, target: { runId, expectedVersion: batch.run(runId).version } });
      assert.equal(result.state, "applied", JSON.stringify(result));
      return commandId;
    };
    const read = createResumeCommandResultQuery(batch.database);

    const resumeId = command("resume", batch.rootId);
    const evidence = read(resumeId);

    assert.ok(evidence.state === "recorded", JSON.stringify(evidence));
    assert.deepEqual(evidence.target, { runId: batch.rootId, expectedVersion: before.get(batch.rootId) });
    assert.deepEqual(new Map(evidence.changes.map(change => [change.runId, change.before])), before);
    for (const change of evidence.changes) assert.ok(change.after > change.before && change.after <= batch.run(change.runId).version, change.runId);
    assert.deepEqual(read(randomUUID()), { state: "unavailable" });
    assert.deepEqual(read(command("pause", batch.rootId)), { state: "unavailable" });
  });

  it("a child held by Pause all resumes with its batch", async () => {
    const batch = await delegatedBatch();
    batch.pauseAll();
    assert.equal(batch.run(batch.cascadeId).pause?.state, "paused");

    const result = batch.operator("resume", batch.rootId);

    assert.equal(batch.run(batch.cascadeId).pause, undefined);
    assert.equal(batch.run(batch.independentId).pause, undefined);
    assert.ok(result.state === "applied" && result.affectedTargets.some(target =>
      target.family === "run" && target.runId === batch.cascadeId));
  });

  it("a child the operator paused directly stays paused while its batch resumes", async () => {
    const batch = await delegatedBatch();
    batch.operator("pause", batch.independentId);
    batch.stopPause([batch.rootId, batch.cascadeId]);

    batch.operator("resume", batch.rootId);

    assert.equal(batch.run(batch.rootId).pause, undefined);
    assert.equal(batch.run(batch.cascadeId).pause, undefined);
    assert.equal(batch.run(batch.independentId).pause?.state, "paused");
    assert.equal(await batch.step(), batch.cascadeId);
  });

  it.each(["requested", "acknowledged"] as const)("keeps a child's %s Worker Pause while its batch resumes", async pauseState => {
    const batch = await delegatedBatch();
    batch.stopPause([batch.rootId, batch.independentId]);
    const claimed = batch.claimNext();
    assert.equal(claimed.envelope.runId, batch.cascadeId);
    const claim = { workerId: batch.workerId, claimGeneration: claimed.claimGeneration };
    const workerPauseId = lifecycleCommandId("worker-pause", { ...claim, runId: batch.cascadeId });
    batch.pause(batch.cascadeId, workerPauseId);
    assert.equal(batch.run(batch.cascadeId).pause?.state, "requested");
    if (pauseState === "acknowledged") {
      requireLifecycleApplied(batch.lifecycle.acknowledgePause({ commandId: randomUUID(), runId: batch.cascadeId, claim }));
      assert.equal(batch.run(batch.cascadeId).pause?.state, "paused");
    }
    const held = batch.run(batch.cascadeId);

    const result = batch.operator("resume", batch.rootId);

    assert.equal(batch.run(batch.rootId).pause, undefined);
    assert.equal(batch.run(batch.independentId).pause, undefined);
    assert.deepEqual(batch.run(batch.cascadeId).pause, held.pause);
    assert.equal(batch.run(batch.cascadeId).version, held.version);
    assert.ok(result.state === "applied" && !result.affectedTargets.some(target =>
      target.family === "run" && target.runId === batch.cascadeId));
  });

  it("serves a batch Resume result and its replay that the dashboard client admits", async () => {
    const batch = await delegatedBatch();
    batch.stopPause([batch.rootId, batch.cascadeId, batch.independentId]);
    const request = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "resume", target: { runId: batch.rootId, expectedVersion: batch.run(batch.rootId).version } });

    const applied = batch.kernel.execute(request);
    const replayed = batch.kernel.execute(request);

    assert.ok(applied.state === "applied", JSON.stringify(applied));
    assert.deepEqual(new Set(applied.affectedTargets.map(target => target.family === "run" ? target.runId : "")),
      new Set([batch.rootId, batch.cascadeId, batch.independentId]));
    assert.deepEqual(checkedCommandResult(request, applied), applied);
    assert.ok(replayed.state === "applied" || replayed.state === "already-applied", JSON.stringify(replayed));
    assert.deepEqual(replayed.affectedTargets, applied.affectedTargets);
    assert.deepEqual(checkedCommandResult(request, replayed), replayed);
  });

  it("a confirmed Assistant Resume proposal changes only the run its card named", async () => {
    const batch = await delegatedBatch();
    batch.stopPause([batch.rootId, batch.cascadeId]);
    const root = batch.run(batch.rootId), restartPaused = batch.run(batch.cascadeId);
    const storage = assistantM1HistoryFixture({ now: NOW, acceptedAt: NOW }), f = typedProposalFixture(storage, NOW);
    const chat = storage.create(), table = createAssistantReferenceTable(1);
    f.ports.runs.read = runId => batch.lifecycle.read(runId);
    const context: AssistantToolContext = { signal: new AbortController().signal, references: table, actorId: "local-operator",
      conversationId: chat, operatorText: "x", assertCurrent() {}, assertRetainedCurrent() {} };
    const accept = (proposalAnswer: unknown = null) => {
      const accepted = storage.history.accept({ ...storage.input(chat), proposalAnswer: AssistantAcceptedTurnSchema.shape.proposalAnswer.parse(proposalAnswer) });
      assert.ok(accepted.state === "accepted");
      return accepted;
    };
    const tool = f.owner.plugin.tools.find(entry => entry.name === "propose_run_action");
    assert.ok(tool?.kind === "proposal");
    const source = accept();
    const draft = await tool.prepare({ run: table.issue("R", batch.rootId, "Batch", { expand: batch.rootId, version: root.version }), action: "resume", check: null }, context);
    const renderedMessageId = randomUUID();
    assert.ok(storage.history.settle(source, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      reply: { id: renderedMessageId, kind: "answer", parts: assistantProposalParts(draft), modelText: "x" } }, NOW));
    const record = f.owner.issue(draft, { conversationId: chat, renderedMessageId, sourceMessageId: source.acceptedTurn.messageId, revision: storage.revision(chat) });
    const effects: string[] = [];
    let result: ReturnType<typeof batch.kernel.execute> | undefined;
    f.knobs.submit = command => {
      f.owner.assertEffect(command.commandId, command);
      effects.push(command.commandId);
      result = batch.kernel.execute(command);
      return result;
    };

    await f.owner.answer(accept({ proposalId: record.snapshot.id, proposalRevision: record.snapshot.revision,
      renderedMessageId: record.snapshot.renderedMessageId, renderedDigest: record.snapshot.renderedDigest }), new AbortController().signal, () => {});

    const [submitted] = f.submitted;
    assert.equal(f.submitted.length, 1);
    assert.ok(submitted?.command.family === "run" && submitted.command.type === "resume");
    assert.equal(submitted.command.source, "assistant");
    assert.deepEqual(submitted.command.target, { runId: batch.rootId, expectedVersion: root.version });
    assert.deepEqual(effects, [submitted.command.commandId]);
    assert.ok(result?.state === "applied", JSON.stringify(result));
    assert.deepEqual(result.affectedTargets, [{ family: "run", runId: batch.rootId }]);
    assert.equal(batch.run(batch.rootId).pause, undefined);
    assert.deepEqual(batch.run(batch.cascadeId).pause, restartPaused.pause);
    assert.equal(batch.run(batch.cascadeId).version, restartPaused.version);
    const settled = f.ports.store.read(record.snapshot.id)?.rows[0]?.result;
    assert.ok(settled?.state === "applied", JSON.stringify(settled));
    assert.deepEqual(settled.runIds, [batch.rootId]);
  });

  it("refuses the whole batch Resume when a paused child's link to its parent cannot be proved", async () => {
    const batch = await delegatedBatch();
    const member = batch.run(batch.independentId);
    const foreignId = randomUUID();
    const foreign = { envelope: { ...member.envelope, runId: foreignId, itemId: deriveItemId(member.envelope.workflow, "10899999"),
      traceId: `${member.envelope.traceId.slice(0, -4)}ffff` }, input: member.input, lifecycle: { state: "queued" },
    claimGeneration: 0, version: 1, createdAt: member.createdAt, updatedAt: member.updatedAt };
    assert.equal(batch.runs.enqueue(foreign).state, "inserted");
    batch.stopPause([batch.rootId, batch.cascadeId, foreignId]);
    const before = [batch.rootId, batch.cascadeId, foreignId].map(runId => batch.run(runId));

    assert.throws(() => batch.operator("resume", batch.rootId), /delegation-child-membership-unavailable/u);

    assert.deepEqual([batch.rootId, batch.cascadeId, foreignId].map(runId => batch.run(runId)), before);
  });

  it("keeps exact-membership bulk Resume outcomes independent of each other", async () => {
    const batch = await delegatedBatch();
    const runIds = [batch.rootId, batch.cascadeId, batch.independentId];
    batch.stopPause(runIds);
    const bulkCommandId = randomUUID();
    const targets = runIds.slice(0, 2).map(runId => ({ runId, expectedVersion: batch.run(runId).version }));
    const request = BulkRunCommandRequestSchema.parse({ commandId: bulkCommandId, bulkCommandId, family: "run", type: "resume",
      source: "dashboard", requestedBy: "local-operator", requestedAt: NOW, mode: "best-effort", targets });
    assert.equal(batch.commands.acceptBulk({ bulkCommandId, request, requestFingerprint: deriveBulkRunCommandFingerprint(request) }).state, "inserted");

    const read = createResumeCommandResultQuery(batch.database);
    for (const target of targets) {
      const child = deriveBulkChildCommand(request, target);
      const result = batch.kernel.execute(child, bulkCommandId);
      assert.equal(result.state, "applied", JSON.stringify(result));
      assert.deepEqual(result.affectedTargets, [{ family: "run", runId: target.runId }]);
      assert.equal(batch.run(target.runId).pause, undefined);
      assert.deepEqual(read(child.commandId), { state: "recorded", commandId: child.commandId, target,
        changes: [{ runId: target.runId, before: target.expectedVersion, after: batch.run(target.runId).version }] });
    }
    assert.deepEqual(read(bulkCommandId), { state: "unavailable" });
    assert.equal(batch.run(batch.independentId).pause?.state, "paused");
  });

  it("keeps a child's earlier stop hold when its root is paused and resumed again", async () => {
    const batch = await delegatedBatch();
    batch.pauseAll();
    const bulkCommandId = randomUUID();
    const target = { runId: batch.rootId, expectedVersion: batch.run(batch.rootId).version };
    const bulk = BulkRunCommandRequestSchema.parse({ commandId: bulkCommandId, bulkCommandId, family: "run", type: "resume",
      source: "dashboard", requestedBy: "local-operator", requestedAt: NOW, mode: "best-effort", targets: [target] });
    assert.equal(batch.commands.acceptBulk({ bulkCommandId, request: bulk, requestFingerprint: deriveBulkRunCommandFingerprint(bulk) }).state, "inserted");
    assert.equal(batch.kernel.execute(deriveBulkChildCommand(bulk, target), bulkCommandId).state, "applied");
    batch.operator("pause", batch.rootId);
    const held = [batch.cascadeId, batch.independentId].map(runId => batch.run(runId));
    assert.ok(held.every(record => record.pause?.state === "paused"));
    const request = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "resume", target: { runId: batch.rootId, expectedVersion: batch.run(batch.rootId).version } });

    const applied = batch.kernel.execute(request);
    const replayed = batch.kernel.execute(request);

    for (const result of [applied, replayed]) {
      assert.ok(result.state === "applied" || result.state === "already-applied", JSON.stringify(result));
      assert.deepEqual(result.affectedTargets, [{ family: "run", runId: batch.rootId }]);
    }
    assert.equal(batch.run(batch.rootId).pause, undefined);
    assert.deepEqual([batch.cascadeId, batch.independentId].map(runId => batch.run(runId)), held);
  });

  it("resumes only the selected nested run when the operator resumes it directly", async () => {
    const { database, execution, run, pause, retryOwnerId, rootId, clock } = await nestedBatch();
    const [page] = database.authority.runs.listChildren(retryOwnerId);
    assert.ok(page);
    const pageId = page.envelope.runId;
    for (const runId of [rootId, retryOwnerId, pageId]) pause(runId);
    const held = [rootId, pageId].map(runId => run(runId));
    const request = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "resume", target: { runId: retryOwnerId, expectedVersion: run(retryOwnerId).version } });

    const applied = execution.kernel.execute(request);
    const replayed = execution.kernel.execute(request);

    for (const result of [applied, replayed]) {
      assert.ok(result.state === "applied" || result.state === "already-applied", JSON.stringify(result));
      assert.deepEqual(result.affectedTargets, [{ family: "run", runId: retryOwnerId }]);
    }
    assert.equal(run(retryOwnerId).pause, undefined);
    assert.deepEqual([rootId, pageId].map(runId => run(runId)), held);
  });

  it("returns the catalogued refusal from a direct Resume POST while a retried member is running", async () => {
    const { clock, database, execution, operator, root, run, step, retryOwnerId } = await nestedBatch();
    const failed = await step();
    assert.equal(failed.outcome.state, "failed");
    assert.equal(operator("retry", failed.run.envelope.runId).state, "applied");
    const retried = database.authority.runs.listChildren(retryOwnerId).find(page => page.envelope.retryOf === failed.run.envelope.runId);
    assert.ok(retried);
    const runtime = database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const workflow = root.envelope.workflow;
    const { workerId } = testWorkerLifetime(database, workflow, 1);
    const claimed = execution.lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId, runtimeConfig: {
      generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint,
    } });
    assert.ok(claimed.state === "applied" && "run" in claimed);
    assert.equal(claimed.run.envelope.runId, retried.envelope.runId);
    const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
    const now = clock.now().toISOString();
    let active = claimed.run;
    for (const state of ["validating", "running"] as const) {
      active = requireLifecycleApplied(execution.lifecycle.workerTransition({
        commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version, claim,
        lifecycle: { state, workerId, claimedAt: now, heartbeatAt: now },
      }));
    }
    assert.equal(active.lifecycle.state, "running");
    const paused = run(retryOwnerId);
    assert.equal(paused.pause?.state, "paused");

    const forbidden = (): never => { throw new Error("unexpected Resume side effect"); };
    const commands = createDashboardCommandService({
      kernel: execution.kernel, projection: { ingestAuthority: forbidden, refreshRun: forbidden },
    });
    const app: DashboardApp = new Hono();
    app.use("/api/v1/commands", operatorMutationIngressGuard, async (c, next) => {
      c.set("requestActorId", LOCAL_OPERATOR_ACTOR_ID);
      await next();
    });
    registerCommandsRoutes(app, {
      clock, commands, commandJournal: database.authority.commands, resolveWriteCommand: request => request,
      protectedCommandAcceptedAt: forbidden, bulkCommandAcceptances: { withTransaction: forbidden },
      intake: { prepare: async () => undefined }, resolveIdentityGateAnswer: forbidden, resolveGateArmAnswer: forbidden,
    });
    const commandId = randomUUID();
    const response = await app.request("http://localhost/api/v1/commands", { method: "POST",
      headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ commandId, family: "run", type: "resume", source: "dashboard",
        requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
        target: { runId: retryOwnerId, expectedVersion: paused.version } }),
    });
    assert.equal(response.status, 422, await response.clone().text());
    assert.deepEqual(await response.json(), {
      state: "rejected", commandId, code: "RUN_RESUME_AWAITS_RETRIED_MEMBERS",
      message: "Retried members are still running. Resume when they finish.",
    });
    assert.deepEqual(run(retryOwnerId), paused);
  });

  it.each(["pending", "settled"] as const)("keeps the nested retry's own Resume available when the page retry is %s", async retryState => {
    const f = await nestedBatch();
    const { database, execution, run, pause, operator, step, retryOwnerId, siblingId, rootId, root } = f;
    const failedPage = await step();
    assert.equal(failedPage.outcome.state, "failed");
    const retry = operator("retry", failedPage.run.envelope.runId);
    assert.equal(retry.state, "applied", JSON.stringify(retry));
    const retriedPage = database.authority.runs.listChildren(retryOwnerId).find(page => page.envelope.retryOf === failedPage.run.envelope.runId);
    assert.ok(retriedPage);
    const pageId = retriedPage.envelope.runId;
    if (retryState === "settled") assert.equal((await step()).outcome.state, "done");
    else pause(pageId);
    pause(rootId);

    const resumed = operator("resume", rootId);
    assert.equal(resumed.state, "applied", JSON.stringify(resumed));
    assert.equal(run(rootId).pause, undefined);
    assert.equal(run(siblingId).pause, undefined);
    assert.equal(run(retryOwnerId).pause?.state, "paused");
    if (retryState === "pending") {
      assert.equal(run(pageId).pause, undefined);
      for (let remaining = 4; remaining > 0 && run(pageId).lifecycle.state !== "terminal"; remaining--) await step();
    }
    assert.equal(run(pageId).lifecycle.state, "terminal");

    const projection = createOperatorProjection({ database, reader: execution.lifecycle,
      descriptors: { resolve: id => f.modules.find(module => module.descriptor.id === id)?.descriptor },
      stateRoot: f.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: root.envelope.contractFingerprint,
      ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
    projection.rebuildFromTimeline();
    assert.equal(projection.queueSurface(retryOwnerId)?.pauseControl?.command, "resume");
    assert.equal(operator("resume", retryOwnerId).state, "applied");
    assert.equal(run(retryOwnerId).pause, undefined);
    const completed = await execution.execute(root, retryWorld.SIGNAL);
    assert.equal(completed.outcomes.at(-1)?.state, "done");
    assert.equal(run(rootId).lifecycle.state, "terminal");
  });
});
