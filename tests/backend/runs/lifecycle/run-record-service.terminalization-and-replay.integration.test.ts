import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { CANONICAL_WORKER_ID as WORKER_ID, createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { deriveTerminalFailureDigest } from "../../../../src/models/run/result.js";
import { NOW, UUID_5, UUID_6 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { fixture, created, runningRun, failureTerminalRequest, cleanup } = createRunRecordServiceTestWorld();

const executorWorld = createRunExecutorTestWorld();
afterEach(cleanup);
afterEach(executorWorld.cleanup);

describe("canonical run-record service", () => {

  it("#9/#10 terminalize is atomic and command replay is exact or divergent", async () => {
    const interrupted = await fixture({
      afterFailureStorageStep: (step) => {
        if (step === "failure") throw new Error("injected terminal settlement failure");
      },
    });
    const interruptedRun = runningRun(interrupted.service, interrupted.request, interrupted.runtimeConfig);
    const interruptedRequest = failureTerminalRequest(
      interruptedRun,
      "84000000-0000-4000-8000-000000000001",
    );
    const before = interrupted.database.getMeta().authorityGeneration;
    assert.throws(
      () => interrupted.service.terminalize(interruptedRequest, personLookupDescriptor),
      /injected terminal settlement failure/,
    );
    assert.equal(interrupted.database.getMeta().authorityGeneration, before);
    assert.equal(interrupted.database.authority.failures.get(UUID_6), undefined);
    assert.equal(interrupted.database.authority.runResults.get(interruptedRun.envelope.runId), undefined);
    assert.equal(interrupted.database.authority.runs.get(interruptedRun.envelope.runId)?.completion, undefined);
    assert.deepEqual(interrupted.service.read(interruptedRun.envelope.runId), {
      state: "present",
      disposition: "live",
      run: interruptedRun,
    });

    const normal = await fixture();
    const running = runningRun(normal.service, normal.request, normal.runtimeConfig);
    const request = failureTerminalRequest(running, "84000000-0000-4000-8000-000000000002");
    const applied = normal.service.terminalize(request, personLookupDescriptor);
    assert.equal(applied.state, "applied");
    if (applied.state !== "applied") throw new Error("terminalize refused");
    assert.equal(applied.run.version, running.version + 1);
    assert.equal(normal.database.authority.failures.listByRun(running.envelope.runId).length, 1);
    const evidence=normal.database.authority.runResults.get(running.envelope.runId);
    assert.ok(evidence);
    assert.equal(evidence.runId,running.envelope.runId);
    const persistedFailure=normal.database.authority.failures.get(UUID_6);assert.ok(persistedFailure);
    assert.deepEqual(evidence.result.value,{kind:"failed-evidence",authorization:request.terminal.authorization,failureDigest:deriveTerminalFailureDigest(persistedFailure)});
    assert.ok(normal.database.authority.runs.get(running.envelope.runId)?.completion);
    const replayGeneration = normal.database.getMeta().authorityGeneration;
    const replay = normal.service.terminalize(request, personLookupDescriptor);
    assert.equal(replay.state, "applied-already");
    if (replay.state !== "applied-already" || !("run" in replay)) throw new Error("terminalize did not replay");
    assert.equal(replay.run.version, applied.run.version);
    assert.equal(normal.database.getMeta().authorityGeneration, replayGeneration);
    assert.deepEqual(normal.service.terminalize({
      ...request,
      terminal: {
        ...request.terminal,
        failure: { ...request.terminal.failure, summary: "Different safe failure summary" },
      },
    }, personLookupDescriptor), {
      state: "refused",
      refusal: { reason: "replay-divergent" },
    });
    assert.equal(normal.database.getMeta().authorityGeneration, replayGeneration);
    assert.equal(normal.service.delete({
      commandId: "84000000-0000-4000-8000-000000000003",
      runId: running.envelope.runId,
      expectedVersion: applied.run.version,
    }).state, "deleted");
    const replayAfterDelete = normal.service.terminalize(request, personLookupDescriptor);
    assert.equal(replayAfterDelete.state, "applied-already");
    assert.ok("tombstone" in replayAfterDelete);
    if (!("tombstone" in replayAfterDelete)) throw new Error("deleted terminal replay lost its tombstone");
    assert.equal(replayAfterDelete.tombstone.runId, running.envelope.runId);
    assert.equal(replayAfterDelete.appliedVersion, applied.run.version);
  });

  it("refuses failure terminalization while a direct tree member is non-terminal", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const anchor = runningRun(service, { ...request, shape: "operation" }, runtimeConfig);
    const member = created(service, {
      ...request,
      commandId: "84000000-0000-4000-8000-000000000007",
      matchKey: "terminalize-active-member",
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
      shape: "operation-member",
      parent: {
        runId: anchor.envelope.runId,
        tracePrefix: anchor.envelope.traceId,
        edgeId: "active-member",
      },
    });

    assert.deepEqual(service.terminalize(
      failureTerminalRequest(anchor, "84000000-0000-4000-8000-000000000008"),
      personLookupDescriptor,
    ), { state: "refused", refusal: { reason: "tree-non-terminal", runId: member.envelope.runId } });
  });

  it("refuses failure terminalization while a nested tree member is non-terminal", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const anchor = runningRun(service, { ...request, shape: "operation" }, runtimeConfig);
    const member = created(service, {
      ...request,
      commandId: "84000000-0000-4000-8000-000000000009",
      matchKey: "terminalize-terminal-member",
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
      shape: "operation-member",
      parent: {
        runId: anchor.envelope.runId,
        tracePrefix: anchor.envelope.traceId,
        edgeId: "terminal-member",
      },
    });
    const terminalMember = service.transition({
      commandId: "84000000-0000-4000-8000-000000000010",
      runId: member.envelope.runId,
      expectedVersion: member.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    });
    assert.equal(terminalMember.state, "applied");
    const grandchild = created(service, {
      ...request,
      commandId: "84000000-0000-4000-8000-000000000011",
      matchKey: "terminalize-active-grandchild",
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
      shape: "operation-member",
      parent: {
        runId: member.envelope.runId,
        tracePrefix: member.envelope.traceId,
        edgeId: "active-grandchild",
      },
    });

    assert.deepEqual(service.terminalize(
      failureTerminalRequest(anchor, "84000000-0000-4000-8000-000000000012"),
      personLookupDescriptor,
    ), { state: "refused", refusal: { reason: "tree-non-terminal", runId: grandchild.envelope.runId } });
  });

  it("refuses a distinct terminal lifecycle self-edge", async () => {
    const { service, request } = await fixture();
    const run = created(service, request);
    const lifecycle = { state: "terminal" as const, outcome: "cancelled" as const, endedAt: NOW };
    const settled = service.transition({
      commandId: "84000000-0000-4000-8000-000000000013",
      runId: run.envelope.runId,
      expectedVersion: run.version,
      lifecycle,
    });
    assert.equal(settled.state, "applied");
    if (settled.state !== "applied") throw new Error("settlement refused");

    assert.deepEqual(service.transition({
      commandId: "84000000-0000-4000-8000-000000000014",
      runId: run.envelope.runId,
      expectedVersion: settled.run.version,
      lifecycle,
    }), {
      state: "refused",
      refusal: {
        reason: "illegal-transition",
        from: "terminal",
        to: "terminal",
        message: "terminal has no self-edge; a settled outcome is settled",
      },
    });
  });

  it("a null display name drops the key and bumps the version, named or not", async () => {
    const { service, request } = await fixture();
    const run = created(service, request);
    const named = service.transition({ commandId: "84000000-0000-4000-8000-000000000017", runId: run.envelope.runId, expectedVersion: run.version, displayName: "Named" });
    if (named.state !== "applied") throw new Error("rename refused");
    const cleared = service.transition({ commandId: "84000000-0000-4000-8000-000000000018", runId: run.envelope.runId, expectedVersion: named.run.version, displayName: null });
    if (cleared.state !== "applied") throw new Error("clear refused");
    assert.equal(Object.hasOwn(cleared.run, "displayName"), false);
    assert.equal(cleared.run.version, named.run.version + 1);
    const again = service.transition({ commandId: "84000000-0000-4000-8000-000000000019", runId: run.envelope.runId, expectedVersion: cleared.run.version, displayName: null });
    if (again.state !== "applied") throw new Error("second clear refused");
    assert.equal(again.run.version, cleared.run.version + 1);
  });

  it("renames and clears a terminal run but still refuses its priority bump", async () => {
    const { service, request } = await fixture();
    const run = created(service, request);
    const settled = service.transition({
      commandId: "84000000-0000-4000-8000-000000000015",
      runId: run.envelope.runId,
      expectedVersion: run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    });
    if (settled.state !== "applied") throw new Error("settlement refused");

    const renamed = service.transition({ commandId: "84000000-0000-4000-8000-000000000016", runId: run.envelope.runId, expectedVersion: settled.run.version, displayName: "Late rename" });
    if (renamed.state !== "applied") throw new Error("terminal rename refused");
    assert.equal(renamed.run.displayName, "Late rename");
    assert.equal(renamed.run.version, settled.run.version + 1);
    assert.deepEqual(renamed.run.lifecycle, settled.run.lifecycle);
    const cleared = service.transition({ commandId: "84000000-0000-4000-8000-000000000020", runId: run.envelope.runId, expectedVersion: renamed.run.version, displayName: null });
    if (cleared.state !== "applied") throw new Error("terminal clear refused");
    assert.equal(Object.hasOwn(cleared.run, "displayName"), false);
    assert.equal(cleared.run.version, renamed.run.version + 1);

    assert.deepEqual(service.transition({
      commandId: "84000000-0000-4000-8000-000000000021",
      runId: run.envelope.runId,
      expectedVersion: cleared.run.version,
      priority: "interactive",
    }), {
      state: "refused",
      refusal: {
        reason: "illegal-transition",
        from: "terminal",
        to: "terminal",
        message: "terminal has no self-edge; a settled outcome is settled",
      },
    });
  });

  it("refuses a rename while a worker owns the run", async () => {
    const { service, request, runtimeConfig } = await fixture();
    created(service, request);
    const claimed = service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig });
    if (claimed.state !== "applied") throw new Error("claim refused");
    assert.deepEqual(service.transition({ commandId: "84000000-0000-4000-8000-000000000022", runId: claimed.run.envelope.runId, expectedVersion: claimed.run.version, displayName: "Mid-run" }),
      { state: "refused", refusal: { reason: "owned-by-worker" } });
  });

  it("#10 journals only request commitments and returns the current version on exact replay", async () => {
    const { service, request, database } = await fixture();
    const protectedRequest={...request,input:{...request.input,parsed:{...request.input.parsed,protectedBindings:[{kind:"test-data-local" as const,inputPath:"emplId" as const,name:"personLookupCanaryEid" as const,sourceId:UUID_6}]}}};
    const run = created(service, protectedRequest);
    const first = service.transition({
      commandId: "85000000-0000-4000-8000-000000000001",
      runId: run.envelope.runId,
      expectedVersion: run.version,
      displayName: "Reviewed name",
    });
    if (first.state !== "applied") throw new Error("rename refused");
    const second = service.transition({
      commandId: "85000000-0000-4000-8000-000000000002",
      runId: run.envelope.runId,
      expectedVersion: first.run.version,
      priority: "interactive",
    });
    if (second.state !== "applied") throw new Error("bump refused");
    const generation = database.getMeta().authorityGeneration;
    const replay = service.transition({
      commandId: "85000000-0000-4000-8000-000000000001",
      runId: run.envelope.runId,
      expectedVersion: run.version,
      displayName: "Reviewed name",
    });
    assert.equal(replay.state, "applied-already");
    if (replay.state !== "applied-already" || !("run" in replay)) throw new Error("rename did not replay");
    assert.equal(replay.run.version, second.run.version);
    assert.equal(database.getMeta().authorityGeneration, generation);
    assert.deepEqual(service.transition({
      commandId: "85000000-0000-4000-8000-000000000001",
      runId: run.envelope.runId,
      expectedVersion: run.version,
      displayName: "Divergent name",
    }), { state: "refused", refusal: { reason: "replay-divergent" } });
    const journal = database.authority.lifecycleJournal.getCommand(request.commandId);
    assert.ok(journal !== undefined && "kind" in journal);
    if (!("kind" in journal)) throw new Error("create journal used the product command arm");
    assert.equal(journal.kind, "run-lifecycle");
    assert.equal(JSON.stringify(journal).includes("10873698"), false);
  });

});
