import { RunContinuationRefusedError } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";
import { readFixtureTimeline } from "../../../support/helpers/storage/captured-logs.js";
import { seedCorruptWriteFenceFixture } from "../../../support/helpers/write-fence-fixture.js";
import { CANONICAL_WORKER_ID as WORKER_ID, createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import { traceSqliteStatements } from "../../../perf/sqlite-statement-counter.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { afterEach, describe, it } from "vitest";
import { coldPreflightRecheckPort, RunRecordService, RunLifecycleRefusedError, isOwnerLost, lifecycleCommandId, requireLifecycleApplied, runContinuationPort, workerRunLifecyclePort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { LATER, NOW, UUID_1, UUID_5, UUID_6, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { settingsFixture } from "../../../support/helpers/backend/settings-activation-fixture.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { planDelegationFanOut } from "../../../../src/models/workflow/delegation.js";
import { plan1Parent, Plan1Input } from "../../../support/fixtures/plan1-operation-workflows.js";

const {fixture, created, runningRun, raceConnection, closeRaceConnections, failureTerminalRequest, cleanup } = createRunRecordServiceTestWorld();

const lifecycleClasses = [
  ["run-record-service.ts", "RunRecordService"],
  ["run-delegation.ts", "RunDelegation"],
  ["run-admission.ts", "RunAdmission"],
  ["run-interrupts.ts", "RunInterrupts"],
  ["run-history.ts", "RunHistory"],
  ["run-journal.ts", "RunJournal"],
] as const;

afterEach(cleanup);

describe("canonical run-record service", () => {

  it("keeps raw lifecycle and history writes off the service instance", async () => {
    const { service } = await fixture();
    assert.equal("operationPort" in service, false);
    assert.equal("historyWrites" in service, false);
    const baseKeys = new Set<string | symbol>([
      "constructor", "dependencies", "hooks", "read", "withRunTreeSnapshot", "list", "create", "assertCurrentExecution",
      "delegationRetryExecution", "admitDelegation", "stopBeforeWrite", "createCanonical", "claimNext", "transition", "renewClaim", "pause",
      "resumePaused", "changePause", "acknowledgePause", "workerTransition", "recoverCrash", "recoverStoppedWrite", "terminalize", "requeue",
      "retry", "recover", "continueDelegations", "delete", "clearHistory", "clearHistoryResult", "replayHistoryDeletion",
      "purge", "deleteTree", "runtimeMatches", "inspectJournal", "recordLifecycleEvent", "recordJournal", "replayRun",
      "replayDeletion", "replayPurge", "heldRecheckRestore",
    ]);
    const unexpected = [];
    for (let layer: object | null = service; layer !== null && layer !== Object.prototype; layer = Reflect.getPrototypeOf(layer)) {
      unexpected.push(...Reflect.ownKeys(layer).filter(key => !baseKeys.has(key)));
    }
    assert.deepEqual(unexpected, []);
  });

  it("refuses a new claim without an admitted slot before journal or publication", async () => {
    const { service, request, runtimeConfig, database, published } = await fixture();
    const run = created(service, { ...request, descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint });
    const commandId = "99000000-0000-4000-8000-000000000099", unadmitted = "person-lookup-worker-9";
    assert.equal(database.authority.workerSlots.get(unadmitted), undefined);
    const before = database.getMeta().authorityGeneration, publications = published.length;
    assert.deepEqual(service.claimNext({ commandId, workflow: WORKFLOW_ID, workerId: unadmitted, runtimeConfig }),
      { state: "refused", refusal: { reason: "none-eligible" } });
    assert.equal(database.getMeta().authorityGeneration, before);
    assert.equal(database.authority.lifecycleJournal.getCommand(commandId), undefined);
    assert.equal(database.authority.lifecycleJournal.findAuditByCommand(commandId), undefined);
    assert.equal(published.length, publications);
    assert.deepEqual(database.authority.runs.get(run.envelope.runId), run);
    assert.equal(runClaim(run), undefined);
    assert.throws(() => database.authority.runs.claimNext({ workflow: WORKFLOW_ID, workerId: unadmitted, now: NOW }),
      /worker-claim-membership-unavailable/);
    assert.equal(database.getMeta().authorityGeneration, before);
    assert.deepEqual(database.authority.runs.get(run.envelope.runId), run);
  });

  it("counts terminal and active runs in SQL without loading run records", async () => {
    const { service, request, database } = await fixture();
    created(service, { ...request, matchKey: "history-count",
      descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint });
    const { value, statements } = traceSqliteStatements(() => database.authority.runs.countByTerminal());
    assert.deepEqual(value, { finished: 0, active: 1 });
    assert.deepEqual(statements.filter(({ sql }) => /SELECT \* FROM runs/u.test(sql)), []);
  });

  it("counts a row whose state column and lifecycle JSON disagree as active", async () => {
    const { service, request, database } = await fixture();
    let sequence = 700;
    const make = (matchKey: string) => created(service, { ...request, matchKey, commandId: `99000000-0000-4000-8000-${String(sequence++).padStart(12, "0")}`,
      descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint });
    const columnOnly = make("drift-column"), jsonOnly = make("drift-json"), finished = make("drift-finished");
    for (const run of [jsonOnly, finished]) {
      const outcome = service.transition({ commandId: lifecycleCommandId("drift-terminal", { runId: run.envelope.runId }),
        runId: run.envelope.runId, expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
      assert.equal(outcome.state, "applied");
    }
    const raw = new DatabaseSync(syntheticDatabasePath(database));
    try {
      raw.prepare("UPDATE runs SET state='terminal', outcome='cancelled' WHERE id=?").run(columnOnly.envelope.runId);
      raw.prepare("UPDATE runs SET state='queued', outcome=NULL WHERE id=?").run(jsonOnly.envelope.runId);
    } finally { raw.close(); }
    assert.deepEqual(database.authority.runs.countByTerminal(), { finished: 1, active: 2 });
  });

  it("table-class coverage drives every public service method and generation class", async () => {
    const { service, request, runtimeConfig, database, lifetime, published } = await fixture();
    const covered = new Set<string>();
    let commandSequence = 100;
    const commandId = () => `99000000-0000-4000-8000-${String(commandSequence++).padStart(12, "0")}`;
    const measure = <T,>(method: string, delta: 0 | 1, call: () => T): T => {
      const before = database.getMeta().authorityGeneration;
      const result = call();
      assert.equal(database.getMeta().authorityGeneration, before + delta, method);
      covered.add(method);
      return result;
    };

    const historyCommand = { commandId: commandId() };
    assert.deepEqual(measure("clearHistoryResult", 0, () => service.clearHistoryResult(historyCommand)),
      { state: "not-recorded", commandId: historyCommand.commandId });
    assert.equal(database.authority.lifecycleJournal.getCommand(historyCommand.commandId), undefined);
    assert.equal(database.authority.lifecycleJournal.findAuditByCommand(historyCommand.commandId), undefined);
    const historyRun = measure("create", 1, () => created(service, {
      ...request, commandId: commandId(), matchKey: "coverage-history",
      descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
    }));
    assert.deepEqual(measure("clearHistory", 0, () => service.clearHistory(historyCommand)),
      { state: "refused", commandId: historyCommand.commandId, reason: "active-runs" });
    assert.deepEqual(measure("clearHistoryResult", 0, () => service.clearHistoryResult(historyCommand)),
      { state: "not-recorded", commandId: historyCommand.commandId });
    assert.equal(database.authority.lifecycleJournal.getCommand(historyCommand.commandId), undefined);
    assert.equal(database.authority.lifecycleJournal.findAuditByCommand(historyCommand.commandId), undefined);
    const historyTerminal = measure("transition", 1, () => service.transition({
      commandId: commandId(), runId: historyRun.envelope.runId, expectedVersion: historyRun.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    }));
    assert.equal(historyTerminal.state, "applied");
    const historyResult = measure("clearHistory", 1, () => service.clearHistory(historyCommand));
    assert.deepEqual(historyResult, { state: "cleared", commandId: historyCommand.commandId, deletedRuns: 1 });
    assert.equal(database.authority.runs.get(historyRun.envelope.runId), undefined);
    assert.equal(database.authority.deletedRuns.get(historyRun.envelope.runId)?.commandId, historyCommand.commandId);
    assert.deepEqual(measure("clearHistory", 0, () => service.clearHistory(historyCommand)), historyResult);
    assert.deepEqual(measure("clearHistoryResult", 0, () => service.clearHistoryResult(historyCommand)), historyResult);

    const sourceResult = measure("create", 1, () => service.create({
      ...request,
      commandId: commandId(),
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
    }));
    if (sourceResult.state !== "applied") throw new Error("coverage create refused");
    let source = sourceResult.run;
    assert.deepEqual(measure("clearHistory", 0, () => service.clearHistory(historyCommand)), historyResult);
    assert.deepEqual(measure("clearHistoryResult", 0, () => service.clearHistoryResult(historyCommand)), historyResult);
    assert.deepEqual(database.authority.runs.get(source.envelope.runId), source);
    const paused = measure("pause", 1, () => service.pause({ commandId: commandId(), runId: source.envelope.runId, expectedVersion: source.version }));
    if (paused.state !== "applied") throw new Error("coverage pause refused");
    const resumed = measure("resumePaused", 1, () => service.resumePaused({ commandId: commandId(), runId: source.envelope.runId, expectedVersion: paused.run.version }));
    if (resumed.state !== "applied") throw new Error("coverage resume refused");
    source = resumed.run;
    assert.deepEqual(measure("continueDelegations", 0, () => service.continueDelegations(source, commandId())), []);
    assert.deepEqual(measure("acknowledgePause", 0, () => service.acknowledgePause({ commandId: commandId(), runId: source.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 } })), { state: "refused", refusal: { reason: "invalid-state" } });
    assert.deepEqual(measure("withRunTreeSnapshot", 0, () => service.withRunTreeSnapshot([source.envelope.runId], runs => runs.map(run => run.envelope.runId))), [source.envelope.runId]);
    measure("read", 0, () => service.read(source.envelope.runId));
    measure("list", 0, () => service.list({ disposition: "live", limit: 10 }));
    const terminal = measure("transition", 1, () => service.transition({
      commandId: commandId(), runId: source.envelope.runId, expectedVersion: source.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    }));
    if (terminal.state !== "applied") throw new Error("coverage transition refused");
    const retry = measure("retry", 1, () => service.retry({
      commandId: commandId(), runId: source.envelope.runId,
      expectedVersion: terminal.run.version, runtimeConfig,
    }, personLookupDescriptor));
    if (retry.state !== "applied") throw new Error("coverage retry refused");
    const settledRetry = service.transition({
      commandId: commandId(), runId: retry.run.envelope.runId, expectedVersion: retry.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    });
    if (settledRetry.state !== "applied") throw new Error("coverage retry setup refused");

    function coverWorkerLifecycle() {
      const workerRun = created(service, {
        ...request,
        commandId: commandId(),
        matchKey: "coverage-worker",
        descriptorVersion: personLookupDescriptor.version,
        contractFingerprint: personLookupDescriptor.contractFingerprint,
      });
      const claim = measure("claimNext", 1, () => service.claimNext({
        commandId: commandId(), workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig,
        }));
      if (claim.state !== "applied" || claim.run.envelope.runId !== workerRun.envelope.runId) {
        throw new Error("coverage claim refused or selected the wrong run");
      }
      measure("assertCurrentExecution", 0, () => service.assertCurrentExecution({ runId: claim.run.envelope.runId,
        claim: { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration } }));
      const activeClaim = runClaim(claim.run);
      assert.ok(activeClaim);
      assert.equal(measure("stopBeforeWrite", 0, () => service.stopBeforeWrite({ runId: claim.run.envelope.runId,
        claim: { workerId: activeClaim.workerId, claimGeneration: activeClaim.claimGeneration } })), false);
      const beforeRetryRead = database.authority.runs.get(claim.run.envelope.runId);
      assert.equal(measure("delegationRetryExecution", 0, () => service.delegationRetryExecution({ runId: claim.run.envelope.runId,
        claim: { workerId: activeClaim.workerId, claimGeneration: activeClaim.claimGeneration } })), undefined);
      assert.deepEqual(database.authority.runs.get(claim.run.envelope.runId), beforeRetryRead);
      const childNode = descriptorRuntimeNodes(plan1Parent.descriptor).find(node => node.kind === "child-run");
      assert.ok(childNode?.kind === "child-run");
      const input = Plan1Input.parse({ emplId: "10800000", text: "same", mode: "ok" });
      const plan = planDelegationFanOut({ edgeId: childNode.edgeId, target: childNode.target, cardinality: childNode.cardinality,
        join: childNode.join, policy: childNode.policy, bound: input, deriveChildItemId: () => source.envelope.itemId });
      measure("admitDelegation", 0, () => assert.throws(() => service.admitDelegation({
        descriptor: plan1Parent.descriptor, owner: childNode, run: source,
        claim: { workerId: activeClaim.workerId, claimGeneration: activeClaim.claimGeneration },
        leaves: [{ node: childNode, scope: { input, outputs: {} } }], signal: new AbortController().signal,
      }, [plan]), (error: unknown) => {
        assert.ok(error instanceof RunLifecycleRefusedError);
        assert.deepEqual(error.outcome, { state: "refused", refusal: { reason: "lost" } });
        return true;
      }));
      const renewed = measure("renewClaim", 1, () => service.renewClaim({
        commandId: commandId(), runId: workerRun.envelope.runId,
        claim: { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration },
      }));
      if (renewed.state !== "applied") throw new Error("coverage renew refused");
      const validating = measure("workerTransition", 1, () => service.workerTransition({
        commandId: commandId(), runId: workerRun.envelope.runId,
        claim: { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration },
        lifecycle: { state: "validating", workerId: WORKER_ID, claimedAt: NOW, heartbeatAt: NOW },
      }));
      if (validating.state !== "applied") throw new Error("coverage worker transition refused");
      const running = service.workerTransition({
        commandId: commandId(), runId: workerRun.envelope.runId,
        claim: { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration },
        lifecycle: {
          state: "running", workerId: WORKER_ID, claimedAt: NOW, heartbeatAt: NOW,
          currentNodeId: "crm-dates",
        },
      });
      if (running.state !== "applied") throw new Error("coverage running transition refused");
      const terminalized = measure("terminalize", 1, () => service.terminalize(
        failureTerminalRequest(running.run, commandId()),
        personLookupDescriptor,
      ));
      if (terminalized.state !== "applied") throw new Error("coverage terminalize refused");
      const directRecoveryCommandId = commandId();
      measure("recover", 0, () => assert.throws(() => service.recover({ commandId: directRecoveryCommandId,
        runId: terminalized.run.envelope.runId, expectedVersion: terminalized.run.version, runtimeConfig }, personLookupDescriptor),
        RunContinuationRefusedError));
      assert.equal(database.authority.lifecycleJournal.getCommand(directRecoveryCommandId), undefined);
      assert.deepEqual(database.authority.runs.get(terminalized.run.envelope.runId), terminalized.run);
    }
    coverWorkerLifecycle();

    const recoverable = created(service, { ...request, commandId: commandId(), matchKey: "coverage-requeue" });
    const recoveryClaim = service.claimNext({
      commandId: commandId(), workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig,
      });
    if (recoveryClaim.state !== "applied" || recoveryClaim.run.envelope.runId !== recoverable.envelope.runId) {
      throw new Error("coverage recovery claim refused or selected the wrong run");
    }
    const requeued = measure("requeue", 1, () => service.requeue({
      commandId: commandId(), runId: recoverable.envelope.runId,
      expectedVersion: recoveryClaim.run.version,
      claim: { workerId: WORKER_ID, claimGeneration: recoveryClaim.run.claimGeneration },
      cause: "recovery",
    }));
    if (requeued.state !== "applied") throw new Error("coverage requeue refused");

    const deleted = measure("delete", 1, () => service.delete({
      commandId: commandId(), runId: source.envelope.runId,
      expectedVersion: terminal.run.version,
    }));
    assert.equal(deleted.state, "deleted");
    const purged = measure("purge", 1, () => service.purge({
      commandId: commandId(), evidenceClass: "diagnostic-bundle", bundleId: UUID_6,
    }));
    assert.deepEqual(purged, { state: "purged", evidenceClass: "diagnostic-bundle", purged: 0 });

    const recoveryCommandId = commandId();
    assert.deepEqual(service.read(UUID_6), { state: "absent", runId: UUID_6 });
    assert.deepEqual(measure("recoverCrash", 0, () => service.recoverCrash({
      commandId: recoveryCommandId, runId: UUID_6, expectedVersion: 1,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      now: NOW,
    }, lifetime)), { state: "refused", refusal: { reason: "lost" } });
    assert.equal(database.authority.lifecycleJournal.getCommand(recoveryCommandId), undefined);
    assert.equal(measure("recoverStoppedWrite", 0, () => service.recoverStoppedWrite(recoveryClaim.run, lifetime)), false);

    const staticCovered = new Set<string>();
    const beforePort = database.getMeta();
    const beforePublications = [...published];
    const failedLaunch = RunRecordService.failedLaunchPort(service);
    staticCovered.add("failedLaunchPort");
    assert.equal(typeof failedLaunch, "function");
    assert.equal("failedLaunchPort" in service, false);
    const coldPort = coldPreflightRecheckPort(service);
    staticCovered.add("coldPreflightRecheckPort");
    assert.equal(Object.isFrozen(coldPort), true);
    assert.deepEqual(Object.keys(coldPort), ["restoreColdPreflightRechecks"]);
    assert.equal(coldPort.restoreColdPreflightRechecks([recoveryClaim.run], WORKFLOW_ID), false);
    assert.deepEqual(database.getMeta(), beforePort);
    assert.deepEqual(published, beforePublications);
    assert.deepEqual(database.authority.runs.get(requeued.run.envelope.runId), requeued.run);

    const staticMethods: string[] = [];
    const publicMethods = lifecycleClasses.flatMap(([file, name], index) => {
      const sourceText = readFileSync(join(process.cwd(), "src/backend/runs/lifecycle", file), "utf8");
      const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
      const serviceClass = sourceFile.statements.find((statement): statement is ts.ClassDeclaration =>
        ts.isClassDeclaration(statement) && statement.name?.text === name);
      assert.ok(serviceClass !== undefined);
      const base = serviceClass.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword);
      assert.equal(base?.types[0].expression.getText(sourceFile), lifecycleClasses[index + 1]?.[1]);
      if (name === "RunInterrupts") {
        const restore = serviceClass.members.find(member => ts.isMethodDeclaration(member)
          && ts.isIdentifier(member.name) && member.name.text === "heldRecheckRestore");
        assert.ok(restore && ts.isMethodDeclaration(restore)
          && restore.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ProtectedKeyword));
      }
      return serviceClass.members
        .filter((member): member is ts.MethodDeclaration => ts.isMethodDeclaration(member) && !ts.isPrivateIdentifier(member.name)
          && !member.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.PrivateKeyword
            || kind === ts.SyntaxKind.ProtectedKeyword || kind === ts.SyntaxKind.AbstractKeyword))
        .flatMap((method) => {
          assert.ok(ts.isIdentifier(method.name), "service public method names remain static identifiers");
          if (method.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.StaticKeyword)) {
            staticMethods.push(method.name.text);
            return [];
          }
          return [method.name.text];
        });
    }).sort();
    assert.deepEqual([...covered].sort(), publicMethods);
    assert.deepEqual([...staticCovered].sort(), staticMethods.sort());
  });

});


describe("worker lifecycle service capability", () => {
  it("separates command authority and stable nested identities", async () => {
    const { service } = await fixture();
    assert.deepEqual(Object.keys(workerRunLifecyclePort(service)).sort(),
      ["acknowledgePause", "admitDelegation", "stopBeforeWrite", "assertCurrentExecution", "delegationRetryExecution", "claimNext", "renewClaim", "requeue", "terminalize", "workerTransition"].sort());
    assert.deepEqual(Object.keys(runContinuationPort(service)), ["transition"]);
    assert.equal(lifecycleCommandId("worker", UUID_1), lifecycleCommandId("worker", UUID_1));
    assert.notEqual(lifecycleCommandId("worker", UUID_1), lifecycleCommandId("continuation", UUID_1));
    assert.notEqual(lifecycleCommandId("continuation", UUID_1), UUID_1);
  });

  it("settles admitted cancellation under both fences; outer rollback removes journal and lifecycle", async () => {
    const { database, service, request, runtimeConfig } = await fixture();
    const run = created(service, request);
    const claimed = requireLifecycleApplied(service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID,
      workerId: WORKER_ID, runtimeConfig }));
    const requested = requireLifecycleApplied(service.transition({ commandId: UUID_6,
      runId: run.envelope.runId, expectedVersion: claimed.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }));
    const terminal = { kind: "cancelled", commandId: lifecycleCommandId("cancel", run.envelope.runId),
      runId: run.envelope.runId, expectedVersion: requested.version,
      claim: { workerId: WORKER_ID, claimGeneration: claimed.claimGeneration }, endedAt: NOW };
    const generation = database.getMeta().authorityGeneration;
    assert.throws(() => database.withAuthorityTransaction(() => {
      assert.equal(service.terminalize(terminal, personLookupDescriptor).state, "applied");
      throw new Error("outer cancellation rollback");
    }), /outer cancellation rollback/);
    assert.equal(database.getMeta().authorityGeneration, generation);
    assert.deepEqual(database.authority.runs.get(run.envelope.runId), requested);
    const settled = requireLifecycleApplied(service.terminalize(terminal, personLookupDescriptor));
    assert.deepEqual(settled.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: NOW });
    const after = database.getMeta().authorityGeneration;
    assert.equal(service.terminalize(terminal, personLookupDescriptor).state, "applied-already");
    assert.deepEqual(service.terminalize({ ...terminal, endedAt: LATER }, personLookupDescriptor),
      { state: "refused", refusal: { reason: "replay-divergent" } });
    assert.equal(database.getMeta().authorityGeneration, after);
  });

  it("finds attempting evidence from an absent run before releasing or cancelling the same item", async () => {
    const { database, service, request, runtimeConfig } = await fixture();
    const run = created(service, request);
    const claimed = requireLifecycleApplied(service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID,
      workerId: WORKER_ID, runtimeConfig }));
    const requested = requireLifecycleApplied(service.transition({ commandId: UUID_6,
      runId: run.envelope.runId, expectedVersion: claimed.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }));
    const absentRunId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const bindingProof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId: absentRunId };
    const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
    const injectedIntent = { ...WRITE_INTENT_ATTEMPTING, workflowId: run.envelope.workflow, itemId: run.envelope.itemId,
      runId: absentRunId, bindingProof, bindingProofDigest };
    const injectedAttempt = { ...WRITE_ATTEMPT, runId: absentRunId, bindingProof, bindingProofDigest };
    seedCorruptWriteFenceFixture(database, { intent: injectedIntent, attempt: injectedAttempt }, DatabaseSync);
    assert.equal(database.authority.writeIntents.listByRun(run.envelope.runId).length, 0);
    const generation = database.getMeta().authorityGeneration;
    assert.equal(database.authority.writeIntents.listAttemptingByItem({
      workflowId: run.envelope.workflow, itemId: run.envelope.itemId }).length, 1);
    assert.equal(database.authority.writeIntents.listAttemptingByItem({
      workflowId: run.envelope.workflow, itemId: UUID_1 }).length, 0);
    assert.throws(() => database.authority.writeIntents.listAttemptingByItem({
      workflowId: run.envelope.workflow, itemId: run.envelope.itemId, extra: true }));
    const result = service.requeue({ commandId: lifecycleCommandId("recovery", run.envelope.runId),
      runId: run.envelope.runId, expectedVersion: requested.version, cause: "recovery", claim: { workerId: WORKER_ID, claimGeneration: requested.claimGeneration } });
    assert.equal(result.state, "recovery-required");
    if (result.state !== "recovery-required") throw new Error("Unfinished write intent did not refuse release");
    assert.equal(result.parked, false);
    assert.deepEqual(result.run, requested);
    assert.equal(database.getMeta().authorityGeneration, generation);

    const raw = new DatabaseSync(syntheticDatabasePath(database));
    try {
      raw.exec("BEGIN IMMEDIATE");
      try {
        assert.deepEqual({ ...raw.prepare("SELECT * FROM write_intents WHERE id=?").get(injectedIntent.writeIntentId) }, {
          id: injectedIntent.writeIntentId, system: injectedIntent.system, idempotency_key: injectedIntent.idempotencyKey,
          idempotency_key_digest: injectedIntent.idempotencyKeyDigest, status: injectedIntent.status,
          generation: injectedIntent.generation, run_id: injectedIntent.runId, payload_json: canonicalJsonStringify(injectedIntent),
          publication_json: null, created_at: injectedIntent.createdAt, updated_at: injectedIntent.updatedAt,
        });
        assert.deepEqual({ ...raw.prepare("SELECT * FROM write_attempts WHERE id=?").get(injectedAttempt.writeAttemptId) }, {
          id: injectedAttempt.writeAttemptId, intent_id: injectedAttempt.writeIntentId, generation: injectedAttempt.generation,
          run_id: injectedAttempt.runId, payload_json: canonicalJsonStringify(injectedAttempt), created_at: injectedAttempt.recordedAt,
        });
        assert.throws(() => raw.prepare("DELETE FROM write_attempts WHERE id=?").run(injectedAttempt.writeAttemptId),
          { message: "retained-evidence-required", code: "ERR_SQLITE_ERROR" });
        assert.throws(() => raw.prepare("DELETE FROM write_intents WHERE id=?").run(injectedIntent.writeIntentId),
          { message: "write-identity-retained", code: "ERR_SQLITE_ERROR" });
        const triggers = [
          { name: "write_attempts_retained", table: "write_attempts" },
          { name: "write_intents_retained", table: "write_intents" },
        ].map(({ name, table }) => {
          const definitions = SQLITE_MIGRATIONS.flatMap(migration => migration.statements.flatMap(statement =>
            [...statement.matchAll(new RegExp(`CREATE TRIGGER ${name} BEFORE DELETE ON ${table}\\n[\\s\\S]*? END;`, "gu"))].map(match => match[0].slice(0, -1))));
          assert.equal(definitions.length, 1);
          const sql = definitions[0]; assert.ok(sql);
          const expected = { type: "trigger", name, tbl_name: table, sql };
          assert.deepEqual({ ...raw.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name=?").get(name) }, expected);
          return expected;
        });
        raw.exec("DROP TRIGGER write_attempts_retained");
        raw.exec("DROP TRIGGER write_intents_retained");
        assert.equal(raw.prepare("DELETE FROM write_attempts WHERE id=?").run(injectedAttempt.writeAttemptId).changes, 1);
        assert.equal(raw.prepare("DELETE FROM write_intents WHERE id=?").run(injectedIntent.writeIntentId).changes, 1);
        for (const trigger of triggers) {
          raw.exec(trigger.sql);
          assert.deepEqual({ ...raw.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name=?").get(trigger.name) }, trigger);
        }
        raw.exec("COMMIT");
      } catch (error) {
        const rollbackFailures: unknown[] = [];
        try { raw.exec("ROLLBACK"); }
        catch (rollbackError) { rollbackFailures.push(rollbackError); }
        if (rollbackFailures.length !== 0) throw new AggregateError([error, ...rollbackFailures], "write-fence-fixture-restoration-unproved", { cause: error });
        throw error;
      }
    } finally { raw.close(); }
    assert.equal(database.getMeta().authorityGeneration, generation);
    const claim = runClaim(requested); assert.ok(claim);
    const terminal = requireLifecycleApplied(service.terminalize({ kind: "cancelled", commandId: lifecycleCommandId("cancel", run.envelope.runId),
      runId: run.envelope.runId, expectedVersion: requested.version,
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, endedAt: NOW }, personLookupDescriptor));
    assert.deepEqual(terminal.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: NOW });
    assert.equal(database.authority.runs.listByWorker(WORKER_ID).some(owned => runClaim(owned) !== undefined), false);
  });
});


for (const finishingGeneration of [2, 3]) {
  it(`rejects generation1 after reassignment; generation${finishingGeneration} finishes and Retry preserves completion`, async () => {
    const f = await fixture(); let next = 20;
    testWorkerPorts(f.database, f.clock, { path: syntheticDatabasePath(f.database), descriptor: personLookupDescriptor, poolIndex: 2 });
    const id = () => `99000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;
    let running = runningRun(f.service, f.request, f.runtimeConfig);
    const stale = failureTerminalRequest(running, id());
    for (let generation = 2; generation <= finishingGeneration; generation++) {
      const held = runClaim(running); assert.ok(held);
      assert.equal(f.service.requeue({ commandId: id(), runId: running.envelope.runId,
        expectedVersion: running.version, cause: "recovery", claim: { workerId: held.workerId, claimGeneration: held.claimGeneration } }).state, "applied");
      const workerId = generation === 2 ? "person-lookup-worker-2" : WORKER_ID;
      const claimed = requireLifecycleApplied(f.service.claimNext({ commandId: id(), workflow: WORKFLOW_ID, workerId, runtimeConfig: f.runtimeConfig }));
      assert.equal(claimed.claimGeneration, generation);
      const claim = { workerId, claimGeneration: generation };
      requireLifecycleApplied(f.service.workerTransition({ commandId: id(), runId: claimed.envelope.runId,
        claim, lifecycle: { state: "validating", workerId, claimedAt: NOW, heartbeatAt: NOW } }));
      running = requireLifecycleApplied(f.service.workerTransition({ commandId: id(), runId: claimed.envelope.runId,
        claim, lifecycle: { state: "running", workerId, claimedAt: NOW, heartbeatAt: NOW, currentNodeId: "crm-dates" } }));
      const before = f.database.getMeta();
      assert.throws(() => f.service.terminalize(stale, personLookupDescriptor), isOwnerLost);
      assert.deepEqual(f.database.getMeta(), before);
      assert.equal(f.database.authority.runs.get(running.envelope.runId)?.completion, undefined);
    }
    const current = failureTerminalRequest(running, id());
    assert.deepEqual(current.terminal.authorization.claim, { workerId: finishingGeneration === 2 ? "person-lookup-worker-2" : WORKER_ID, claimGeneration: finishingGeneration });
    const terminal = requireLifecycleApplied(f.service.terminalize(current, personLookupDescriptor));
    assert.equal(terminal.completion?.claim.claimGeneration, finishingGeneration);
    const retry = requireLifecycleApplied(f.service.retry({ commandId: id(), runId: terminal.envelope.runId,
      expectedVersion: terminal.version, runtimeConfig: f.runtimeConfig }, personLookupDescriptor));
    assert.notEqual(retry.envelope.runId, terminal.envelope.runId);
    assert.equal(retry.envelope.retryOf, terminal.envelope.runId);
    assert.equal(retry.completion, undefined);
    assert.deepEqual(f.database.authority.runs.get(terminal.envelope.runId), terminal);
    assert.equal(f.service.terminalize(current, personLookupDescriptor).state, "applied-already");
    const claims = readFixtureTimeline(f.database).filter((record) => record.payload.kind === "span" && record.payload.event.t === "run.claimed");
    assert.equal(claims.length, finishingGeneration);
    claims.forEach((record, index) => {
      assert.ok(record.payload.kind === "span" && record.payload.event.t === "run.claimed");
      assert.equal(record.payload.event.claimGeneration, index + 1);
    });
  });
}

it("competing connections cannot accept conflicting failure settlements", async () => {
  const f = await fixture(), queued = created(f.service, { ...f.request,
    descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint });
  const connections: Awaited<ReturnType<typeof raceConnection>>[] = [];
  try {
    connections.push(await raceConnection({ path: join(f.root, "state.db"), now: NOW, runId: queued.envelope.runId,
      operation: { kind: "own-terminal-failure", runtimeConfig: f.runtimeConfig } }, f.lifetime));
    const running = f.database.authority.runs.get(queued.envelope.runId); assert.ok(running);
    assert.equal(running.lifecycle.state, "running");
    const claim = runClaim(running); assert.ok(claim);
    const firstOwner = connections[0]; assert.ok(firstOwner?.pid !== undefined);
    assert.ok(f.database.authority.workerSlots.get(claim.workerId));
    const firstRequest = failureTerminalRequest(running, "99000000-0000-4000-8000-000000000051");
    const secondRequest = failureTerminalRequest(running, "99000000-0000-4000-8000-000000000052");
    secondRequest.terminal.failure.failureId = UUID_5;
    secondRequest.terminal.authorization.failureId = UUID_5;
    firstOwner.terminalFailure(firstRequest);
    connections.push(await raceConnection({ path: join(f.root, "state.db"), now: NOW, runId: running.envelope.runId,
      operation: { kind: "terminal-failure", request: { commandId: secondRequest.commandId, terminal: secondRequest.terminal } } }, f.lifetime));
    const [first, second] = connections; assert.ok(first && second && typeof first.release === "function" && typeof second.release === "function");
    assert.deepEqual(first.ready, { type: "ready" }); assert.deepEqual(second.ready, { type: "ready" });
    first.run(); assert.deepEqual(await first.next(), { type: "reserved" });
    second.run(); const busy = await second.next(); assert.equal(busy.type, "error");
    if (busy.type !== "error") throw new Error("competing settlement did not encounter held transaction");
    assert.match(busy.message, /locked|busy/);
    assert.deepEqual(f.database.authority.runs.get(running.envelope.runId), running);
    await first.release();
    const accepted = await first.next(); assert.equal(accepted.type, "result");
    if (accepted.type !== "result") throw new Error("winning settlement missing");
    assert.equal(accepted.outcome.state, "applied");
    await second.release(); second.run();
    assert.deepEqual(await second.next(), { type: "error", message: "run lifecycle lost" });
    assert.equal(f.database.authority.failures.listByRun(running.envelope.runId).length, 1);
    assert.equal(f.database.authority.failures.get(UUID_5), undefined);
    assert.equal(f.database.authority.lifecycleJournal.getCommand(secondRequest.commandId), undefined);
  } finally {
    await closeRaceConnections(connections);
  }
});


describe("current settings selection",()=>{
  it("retry selects active settings and preserves source and journal replay",async ()=>{
    const f=await settingsFixture();
    try{
      const source=f.create(),terminal=requireLifecycleApplied(f.service.transition({commandId:UUID_5,
        runId:source.envelope.runId,expectedVersion:source.version,lifecycle:{state:"terminal",outcome:"cancelled",endedAt:f.clock.now().toISOString()}}));
      assert.equal(f.save({"timeouts.taskMs":{set:90000}}).state,"applied");
      const selected=f.database.authority.runtimeConfig.get();assert.ok(selected);
      const request={commandId:"83000000-0000-4000-8000-000000000091",runId:terminal.envelope.runId,
        expectedVersion:terminal.version,runtimeConfig:selectRunRuntime(f.database.authority)};
      const next=requireLifecycleApplied(f.service.retry(request,personLookupDescriptor));
      assert.equal(next.envelope.configSnapshotId,selected.configSnapshotId);
      assert.equal(next.envelope.configFingerprint,selected.configFingerprint);
      assert.notEqual(next.envelope.configSnapshotId,terminal.envelope.configSnapshotId);
      assert.deepEqual(next.input,terminal.input);
      assert.deepEqual(f.database.authority.runs.get(terminal.envelope.runId),terminal);
      assert.equal(f.save({"timeouts.taskMs":{clear:true}}).state,"applied");
      const generation=f.database.getMeta().authorityGeneration;
      assert.deepEqual(requireLifecycleApplied(f.service.retry(request,personLookupDescriptor)),next);
      assert.equal(f.database.getMeta().authorityGeneration,generation);
    }finally{await f.close();}
  });
});

it("direct creation selects current settings while exact replay retains the original snapshot",async ()=>{
  const f=await settingsFixture();
  try{
    assert.equal(f.save({"timeouts.taskMs":{set:90000}}).state,"applied");
    const selected=f.database.authority.runtimeConfig.get();assert.ok(selected);
    const request=f.request(),next=created(f.service,request);
    assert.equal(next.envelope.configSnapshotId,selected.configSnapshotId);
    assert.equal(next.envelope.configFingerprint,selected.configFingerprint);
    assert.equal(f.save({"timeouts.taskMs":{clear:true}}).state,"applied");
    const generation=f.database.getMeta().authorityGeneration;
    assert.deepEqual(requireLifecycleApplied(f.service.create(request)),next);
    assert.equal(f.database.getMeta().authorityGeneration,generation);
  }finally{await f.close();}
});
