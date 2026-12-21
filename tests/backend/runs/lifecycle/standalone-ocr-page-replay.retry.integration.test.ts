import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createRetryCommandResultQuery } from "../../../../src/backend/runs/queries/retry-command-result.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { RunCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { READING_ID } from "../../../support/fixtures/ocr/source-pages.js";
import { retryAuditFixture, retryLifecycleFixture } from "../../../support/fixtures/retry-command-result-fixture.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { prepareReview } from "../../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function fixture() {
  const parent = workflowModuleOf("standalone-ocr");
  const context = await prepareReview(world, { parent, ocrProviderAvailable: () => true, failSubscriptionPageOnce: 1 });
  const { canonical, sources, artifacts, rendered } = context;
  const upload = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "sample.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode("%PDF-1.7\nSynthetic Retry source\n%%EOF") });
  const image = await artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  rendered.value = { pageCount: 1, pages: [{ sourcePage: 1, image }] };
  const queued = canonical.start(parent.descriptor, { document: upload.artifact, fileName: upload.fileName,
    readingId: READING_ID, formType: "emergency-contact", reading: { kind: "subscription" }, rosterMode: "none" }, { dryRun: false });
  return { ...context, queued };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function command(f: Fixture, run: RunRecord, type: "cancel" | "retry") {
  return RunCommandRequestSchema.parse({ commandId: randomUUID(), family: "run", type, source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: f.clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version } });
}

function attempts({ database: { authority }, queued: { envelope: { workflow, itemId } } }: Fixture) {
  return authority.runs.listByItem({ workflow, itemId }).toSorted((a, b) => a.envelope.attempt - b.envelope.attempt);
}

function crashed(f: Fixture) {
  const { admission, canonical, database, clock, path, stores, queued } = f;
  const lock = admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const { workflow, runId } = queued.envelope;
  const { workerId } = testAdmittedWorker(database, clock, { path, workflow, poolIndex: 1,
    browserSystems: stores.stores.flatMap(store => store.kind === "browser" ? [store.namespace] : []) });
  const claimed = requireLifecycleApplied(canonical.lifecycle.claimNext({
    commandId: randomUUID(), workflow, workerId, runtimeConfig: selectRunRuntime(database.authority),
  }));
  assert.equal(claimed.envelope.runId, runId);
  const run = requireLifecycleApplied(canonical.lifecycle.recoverCrash({
    commandId: randomUUID(), runId, expectedVersion: claimed.version,
    claim: { workerId, claimGeneration: claimed.claimGeneration }, now: clock.now().toISOString(),
  }, lock));
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed" && run.lifecycle.failureId);
  assert.partialDeepStrictEqual(database.authority.failures.get(run.lifecycle.failureId), {
    code: "RUN_INTERRUPTED_BY_CRASH", writeState: "not-attempted",
  });
  const result = database.authority.runResults.get(runId);
  assert.ok(result);
  assert.equal(terminalEvidenceResult(result)?.kind, "failed-evidence");
  return run;
}

it("refuses Retry of the failed terminal issued by real Standalone OCR crash recovery", async () => {
  const f = await fixture(), source = crashed(f);
  const request = command(f, source, "retry");
  const refused = f.canonical.kernel.execute(request);
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
  assert.match(refused.message, /Open Rerun to review unfinished steps/u);
  assert.deepEqual(attempts(f), [source]);
  assert.equal(f.database.authority.lifecycleJournal.getCommand(lifecycleCommandId("operator-retry", request.commandId)), undefined);
  assert.equal(f.ocrCalls(), 0);
});

it("withholds recorded Retry evidence for a real crash terminal even with matching historical journals", async () => {
  const f = await fixture(), source = crashed(f);
  const { database, canonical, resolve } = f;
  const request = command(f, source, "retry");
  const successor = RunRecordSchema.parse({ ...f.queued, envelope: { ...f.queued.envelope,
    runId: randomUUID(), retryOf: source.envelope.runId, attempt: source.envelope.attempt + 1 } });
  const retry = retryLifecycleFixture(request.commandId, request.target, successor);
  database.withAuthorityTransaction(({ commands, commandAudits, lifecycleJournal }) => {
    commands.insert(request);
    commandAudits.insert(retryAuditFixture(request, request.target.runId, successor.envelope.runId));
    lifecycleJournal.insertCommand(retry.command);
    lifecycleJournal.insertAudit(retry.settlement);
  });
  const query = createRetryCommandResultQuery(database, { read: id => id === successor.envelope.runId
    ? { state: "present", disposition: "live", run: successor } : canonical.lifecycle.read(id) }, { resolve });
  assert.deepEqual(query({ commandId: request.commandId, actor: LOCAL_OPERATOR_ACTOR_ID, target: request.target }), { state: "unavailable" });
});

async function settleSource(f: Fixture, outcome: "failed" | "cancelled") {
  const { canonical, queued } = f;
  if (outcome === "cancelled") {
    assert.equal(canonical.kernel.execute(command(f, queued, "cancel")).state, "applied");
  } else {
    const signal = new AbortController().signal;
    for (let turn = 0; turn < 3; turn++) {
      const result = await canonical.execute(queued, signal);
      if (result.run?.lifecycle.state === "terminal") break;
    }
  }
  const [source] = attempts(f);
  assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.outcome === outcome);
  return source;
}

it.each(["failed", "cancelled"] as const)("refuses a second Retry of an older %s attempt and preserves its original receipt", async outcome => {
  const f = await fixture();
  const { database, canonical, resolve } = f;
  const source = await settleSource(f, outcome);
  const original = command(f, source, "retry");
  assert.equal(canonical.kernel.execute(original).state, "applied");
  const [, successor] = attempts(f);
  assert.ok(successor?.envelope.retryOf === source.envelope.runId);
  assert.equal(canonical.kernel.execute(command(f, successor, "cancel")).state, "applied");
  const before = attempts(f);
  const [, latest] = before;
  assert.ok(latest?.lifecycle.state === "terminal" && latest.lifecycle.outcome === "cancelled");
  const duplicate = command(f, source, "retry");
  assert.partialDeepStrictEqual(canonical.kernel.execute(duplicate), { state: "rejected", code: "policy-refused" });
  assert.deepEqual(attempts(f), before);
  assert.equal(database.authority.lifecycleJournal.getCommand(lifecycleCommandId("operator-retry", duplicate.commandId)), undefined);
  assert.equal(canonical.kernel.execute(command(f, latest, "retry")).state, "applied");
  const [, , third] = attempts(f);
  assert.equal(third?.envelope.retryOf, latest.envelope.runId);
  assert.equal(canonical.kernel.execute(original).state, "already-applied");
  const query = createRetryCommandResultQuery(database, canonical.lifecycle, { resolve });
  const lookup = { commandId: original.commandId, actor: LOCAL_OPERATOR_ACTOR_ID, target: original.target };
  assert.deepEqual(query(lookup), { state: "recorded", commandId: original.commandId, target: original.target,
    successorRunId: successor.envelope.runId });
  assert.deepEqual(query({ ...lookup, commandId: duplicate.commandId }), { state: "unavailable" });
});
