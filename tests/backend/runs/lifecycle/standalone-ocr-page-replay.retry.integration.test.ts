import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHATGPT_OCR_MODEL } from "../../../../src/backend/processing/providers/chatgpt-ocr-adapter.js";
import { childRunControls } from "../../../../src/backend/runs/queries/emergency-contact-filing-presentation.js";
import { failureRetry } from "../../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { buildRunDetail, readRunDetailBody, readRunPanel, readRunPanels, readRunSectionBody } from "../../../../src/backend/runs/queries/run-detail.js";
import { bindRunDetailReadLane, buildModelPanel } from "../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { ReadSupersededError, type DashboardReadLanes } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { createReadModel } from "../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema, type RunDetailSectionResponse, type RunDetailWire } from "../../../../src/models/dashboard/run-detail.js";
import { createOperatorRunDetail, runDetailLane } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { admitStandaloneOcrRetry, readStandaloneOcrPageReplay, standaloneOcrPageRetryRoot, standaloneOcrRetryRefusal } from "../../../../src/backend/runs/lifecycle/standalone-ocr-page-replay.js";
import { inspectArtifactDeletionFile } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { transferBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { descriptorSetHash, workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { RunCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { PositiveIntSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { READING_ID, sourceFixture, submittedPage } from "../../../support/fixtures/ocr/source-pages.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { prepareReview } from "../../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function fixture(options: { record?: boolean; matchingFailure?: boolean; partial?: boolean; subscriptionModel?: string; onSubscriptionRead?: () => void } = {}) {
  const parent = workflowModuleOf("standalone-ocr");
  const sample = submittedPage(sourceFixture(1).inputs[0], "Example, Alex").record;
  assert.ok(sample);
  const context = await prepareReview(world, { parent, ocrProviderAvailable: () => true,
    ...(options.record ? { subscriptionAnswers: { ...sample.answers, "employee.name": { state: "absent", reason: "blank" } } } : {}),
    ...(options.matchingFailure ? { failSubscriptionPageOnce: options.partial ? 2 : 1 }
      : options.onSubscriptionRead === undefined ? { disconnectSubscriptionPageOnce: options.partial ? 2 : 1 } : {}),
    subscriptionModel: options.subscriptionModel ?? CHATGPT_OCR_MODEL,
    ...(options.onSubscriptionRead === undefined ? {} : { onSubscriptionRead: options.onSubscriptionRead }) });
  const { canonical, sources, artifacts, rendered } = context;
  const upload = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "sample.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode("%PDF-1.7\nSynthetic Retry source\n%%EOF") });
  const image = await artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  const pages = options.partial ? [{ sourcePage: 1, image }, { sourcePage: 2, image }] : [{ sourcePage: 1, image }];
  rendered.value = { pageCount: pages.length, pages };
  const queued = canonical.start(parent.descriptor, { document: upload.artifact, fileName: upload.fileName,
    readingId: READING_ID, formType: "emergency-contact", reading: { kind: "subscription" }, rosterMode: "none" }, { dryRun: false });
  return { ...context, queued, upload };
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
  const { database, canonical } = f;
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
});

function runningPage(f: Fixture) {
  const [page] = f.database.authority.runs.listByWorkflow("ocr-page");
  assert.ok(page?.lifecycle.state === "running" && page.lifecycle.currentNodeId === "extract");
  assert.equal(f.ocrCalls(), 1);
  assert.deepEqual(f.database.authority.runCheckpoints.listByAttempt("ocr-page", page.envelope.itemId, "extract", page.envelope.attempt), []);
  return page;
}

function refusesUnconfirmed(f: Fixture) {
  const [source] = attempts(f);
  assert.ok(source?.lifecycle.state === "terminal");
  const projection = createOperatorProjection({ database: f.database, stateRoot: f.harness.authority.stateRoot, clock: f.clock,
    reader: f.canonical.lifecycle, appVersion: "0.1.0", descriptorSetHash: descriptorSetHash([source.envelope.contractFingerprint]),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const row = projection.queueSurface(source.envelope.runId);
  assert.ok(row);
  assert.equal(row.cardLine, "Page 1 has no confirmed reading · Rerun");
  assert.ok(row.actions.some(action => action.kind === "navigation" && action.navigate.kind === "rerun"));
  assert.ok(row.actions.every(action => action.kind !== "command" || action.command !== "retry"));
  const result = f.canonical.kernel.execute(command(f, source, "retry"));
  assert.partialDeepStrictEqual(result, { state: "rejected", code: "invalid-state", message: "Page 1 has no confirmed reading · Rerun" });
  assert.deepEqual(attempts(f), [source]);
  assert.equal(f.ocrCalls(), 1);
}

it("refuses identical disconnected prose returned after the adapter received the page", async () => {
  const f = await fixture({ matchingFailure: true });
  await settleSource(f, "failed");
  const [page] = f.database.authority.runs.listByWorkflow("ocr-page");
  assert.ok(page?.lifecycle.state === "terminal" && page.lifecycle.failureId);
  const failure = f.database.authority.failures.get(page.lifecycle.failureId);
  assert.ok(failure && failure.code === "PROVIDER_UNAVAILABLE");
  assert.match(failure.summary, /OCR provider not connected$/u);
  refusesUnconfirmed(f);
});

it("refuses Retry after a provider invocation loses its response", async () => {
  const f = await fixture({ onSubscriptionRead: () => { throw new Error("Synthetic lost response"); } });
  await settleSource(f, "failed");
  refusesUnconfirmed(f);
});

it("requires a fresh reading after cancellation inside the provider before the extract commit", async () => {
  const controller = new AbortController();
  let cancelled: string | undefined;
  const f = await fixture({ onSubscriptionRead: () => {
    runningPage(f);
    const root = attempts(f)[0];
    assert.ok(root);
    cancelled = f.canonical.kernel.execute(command(f, root, "cancel")).state;
    controller.abort();
  } });
  const result = await f.canonical.execute(f.queued, controller.signal);
  assert.equal(cancelled, "applied");
  assert.equal(result.outcomes.at(-1)?.state, "abandoned");
  const [page] = f.database.authority.runs.listByWorkflow("ocr-page");
  assert.ok(page?.lifecycle.state === "terminal" && page.lifecycle.outcome === "cancelled");
  const [claim] = f.database.authority.runStateFacts.list(page.envelope.runId).filter(row => row.fact.kind === "claimed");
  assert.ok(claim?.fact.kind === "claimed");
  for (let turn = 0; turn < 2 && attempts(f)[0]?.lifecycle.state !== "terminal"; turn++) {
    const next = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.queued.envelope.workflow,
      workerId: claim.fact.workerId, runtimeConfig: selectRunRuntime(f.database.authority) });
    assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  }
  refusesUnconfirmed(f);
});

it("recovers the running page across a store and executor restart after dispatch without resending it", async () => {
  let reopened: Fixture["database"] | undefined;
  const f = await fixture({ onSubscriptionRead: () => {
    runningPage(f);
    reopened = transferBoundFixtureWorkers(f.database, f.admission, f.harness.authority.profile.machine, f.clock);
    f.harness.authority.replaceClosedDatabase(reopened);
  } });
  await assert.rejects(f.canonical.execute(f.queued, new AbortController().signal), /canonical child fixture failed/u);
  assert.ok(reopened);
  const database = reopened, { authority } = database;
  const [page] = authority.runs.listByWorkflow("ocr-page");
  assert.ok(page?.lifecycle.state === "running" && page.lifecycle.currentNodeId === "extract");
  assert.equal(authority.runStateFacts.list(page.envelope.runId).at(-1)?.fact.kind, "step-started");
  const canonical = canonicalChildExecution({ ...f.harness.deps, authority: database, artifacts: f.artifacts,
    emitter: createTimelineEmitter({ repository: authority.timelineEvents, clock: f.clock }) }, database, f.path, {
    resolve: f.resolve, options: { verifyOcrRerunPdf: ref => { inspectArtifactDeletionFile(f.admission, ref); } },
  });
  const lock = f.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const recovered = requireLifecycleApplied(canonical.lifecycle.recoverCrash({ commandId: randomUUID(),
    runId: page.envelope.runId, expectedVersion: page.version, now: f.clock.now().toISOString(),
    claim: { workerId: page.lifecycle.workerId, claimGeneration: page.claimGeneration } }, lock));
  assert.ok(recovered.lifecycle.state === "terminal" && recovered.lifecycle.outcome === "failed" && recovered.lifecycle.failureId);
  assert.equal(authority.failures.get(recovered.lifecycle.failureId)?.code, "RUN_INTERRUPTED_BY_CRASH");
  const restarted = { ...f, canonical, database };
  await settleSource(restarted, "failed");
  refusesUnconfirmed(restarted);
});

it("rejects Retry after the PDF payload changes under identical upload metadata", async () => {
  const f = await fixture({ partial: true });
  const source = await settleSource(f, "failed");
  const { artifact } = f.upload;
  const stored = f.database.authority.ocrReviews.source(artifact.id);
  assert.ok(stored);
  assert.equal(f.ocrCalls(), 1);
  writeFileSync(join(f.admission.artifactRoot, `${artifact.sha256}.artifact`),
    JSON.stringify({ ref: artifact, payloadBase64: Buffer.alloc(artifact.bytes, 65).toString("base64") }));
  assert.partialDeepStrictEqual(f.canonical.kernel.execute(command(f, source, "retry")),
    { state: "rejected", code: "invalid-state", message: "Could not verify the original PDF" });
  assert.deepEqual(f.database.authority.ocrReviews.source(artifact.id), stored);
  assert.deepEqual(attempts(f), [source]);
  assert.equal(f.ocrCalls(), 1);
});

it("refuses an otherwise intact reading from a different worker model", async () => {
  const f = await fixture({ partial: true, subscriptionModel: "previous-test-model" });
  const source = await settleSource(f, "failed");
  assert.equal(f.ocrCalls(), 1);
  assert.partialDeepStrictEqual(f.canonical.kernel.execute(command(f, source, "retry")),
    { state: "rejected", code: "invalid-state", message: "Page 1 has no confirmed reading · Rerun" });
  assert.deepEqual(attempts(f), [source]);
  assert.equal(f.ocrCalls(), 1);
});

it.each(["provenance", "origins", "observed time"] as const)("rejects damaged extract %s with unchanged output and publication", async damage => {
  const f = await fixture({ partial: true });
  const source = await settleSource(f, "failed");
  const { authority } = f.database, { runCheckpoints } = authority;
  assert.equal(standaloneOcrRetryRefusal(authority, source, f.resolve), undefined);
  const damaged = { ...authority, runCheckpoints: { ...runCheckpoints,
    listByAttempt: (...args: Parameters<typeof runCheckpoints.listByAttempt>) => runCheckpoints.listByAttempt(...args)
      .map(row => {
        if (row.nodeId !== "extract") return row;
        if (damage === "origins") return { ...row, observationOrigins: [] };
        if (damage === "observed time") return { ...row, provenance: row.provenance.map(fact => ({ ...fact, originalObservedAt: IsoInstantSchema.parse("2000-01-01T00:00:00.000Z") })) };
        return { ...row, provenance: [] };
      }) } };
  assert.partialDeepStrictEqual(standaloneOcrRetryRefusal(damaged, source, f.resolve),
    { reason: "illegal-transition", message: "Page 1 has no confirmed reading · Rerun" });
  assert.equal(f.ocrCalls(), 1);
});

async function failedSibling(reason: "lost response" | "matching message" | "changed PDF") {
  let calls = 0;
  const f = await fixture({ record: true, partial: true, matchingFailure: reason === "matching message",
    ...(reason === "lost response" ? { onSubscriptionRead: () => {
      if (++calls === 2) throw new Error("Synthetic lost response");
    } } : {}) });
  const { database, canonical, resolve, clock, harness } = f;
  const { authority } = database, reader = canonical.lifecycle;
  const signal = new AbortController().signal;
  await canonical.execute(f.queued, signal);
  const { run } = await canonical.execute(f.queued, signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const page = authority.runs.listByWorkflow("ocr-page").find(row => row.lifecycle.state === "terminal" && row.lifecycle.outcome === "failed");
  assert.ok(page?.envelope.parent && page.lifecycle.state === "terminal" && page.lifecycle.failureId);
  const failure = authority.failures.get(page.lifecycle.failureId);
  assert.ok(failure && failure.code === "PROVIDER_UNAVAILABLE");
  assert.equal(failure.causeChain.some(cause => cause.ocrDispatch === "adapter-absent"), reason === "changed PDF");
  const review = authority.ocrReviews.latest(page.envelope.parent.runId);
  assert.deepEqual(review?.seed.review.pages.map(item => item.disposition), ["record", "failed"]);
  const stateRoot = harness.authority.stateRoot;
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash([run.envelope.contractFingerprint]), ledger: createTransactionHistory(authority), descriptors: { resolve } });
  const detail = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader,
    canonical: { reader, database, descriptors: { resolve }, verifyOcrRerunPdf: f.verifyOcrRerunPdf },
    trust: { getFailure: authority.failures.get, countFailuresByFingerprint: authority.failures.countByFingerprint,
      ensureReceipt: () => { throw new Error("Unexpected receipt read"); } } });
  const offered = (expected: boolean) => {
    assert.equal(childRunControls(detail.canonical, page).retryAvailable, expected);
    assert.equal(failureRetry(detail, page, failure) !== undefined, expected);
  };
  return { f, page, review, offered, authority, detail, projection, parentId: page.envelope.parent.runId };
}

it.each(["lost response", "matching message", "changed PDF"] as const)("blocks a direct page replacement after a record and a %s", async reason => {
  const { f, page, review, offered, authority, parentId } = await failedSibling(reason);
  const before = authority.runs.listByWorkflow("ocr-page");
  if (reason === "changed PDF") {
    offered(true);
    const { artifact } = f.upload;
    writeFileSync(join(f.admission.artifactRoot, `${artifact.sha256}.artifact`),
      JSON.stringify({ ref: artifact, payloadBase64: Buffer.alloc(artifact.bytes, 65).toString("base64") }));
  }
  offered(false);
  const request = command(f, page, "retry");
  assert.partialDeepStrictEqual(f.canonical.kernel.execute(request), { state: "rejected", code: "invalid-state",
    message: reason === "changed PDF" ? "Could not verify the original PDF" : "Page 2 has no confirmed reading · Rerun" });
  assert.deepEqual(authority.runs.listByWorkflow("ocr-page"), before);
  assert.deepEqual(authority.ocrReviews.latest(parentId), review);
  assert.deepEqual(authority.ocrReviews.snapshots(parentId), []);
  assert.equal(authority.lifecycleJournal.getCommand(lifecycleCommandId("operator-retry", request.commandId)), undefined);
  assert.equal(f.ocrCalls(), reason === "changed PDF" ? 1 : 2);
});

it("refuses a later direct replacement claim with missing extract history", async () => {
  const { f, page, offered, authority } = await failedSibling("changed PDF");
  offered(true);
  assert.equal(f.canonical.kernel.execute(command(f, page, "retry")).state, "applied");
  const replacement = authority.runs.listByWorkflow("ocr-page").find(row => row.envelope.retryOf === page.envelope.runId);
  assert.ok(replacement && page.completion?.kind === "failed");
  const root = standaloneOcrPageRetryRoot(authority.runs, replacement);
  assert.equal(root?.envelope.runId, f.queued.envelope.runId);
  assert.ok(root);
  const now = f.clock.now().toISOString();
  const claimed = RunRecordSchema.parse({ ...replacement, claimGeneration: 2, lifecycle: {
    state: "claimed", workerId: page.completion.claim.workerId, claimedAt: now, heartbeatAt: now } });
  assert.throws(() => readStandaloneOcrPageReplay(authority, { root, page: claimed, nodeId: "extract" }), /Page 2 has no confirmed reading/u);
  assert.equal(f.ocrCalls(), 1);
});

it.each(["before claim cursor", "before claim time", "before failure", "after termination", "reversed"] as const)(
  "refuses disconnected extract evidence %s for both document and page Retry", async damage => {
    const f = await fixture();
    const source = await settleSource(f, "failed");
    const { authority } = f.database, { runStateFacts } = authority;
    const [page] = authority.runs.listByWorkflow("ocr-page");
    assert.ok(page);
    assert.equal(admitStandaloneOcrRetry(authority, page, f.resolve, f.verifyOcrRerunPdf), undefined);
    assert.equal(standaloneOcrRetryRefusal(authority, source, f.resolve), undefined);
    const rows = runStateFacts.list(page.envelope.runId);
    const last = rows.at(-1);
    assert.ok(last);
    const damaged = rows.map(row => {
      const { fact } = row;
      if (damage === "before claim cursor" && fact.kind === "claimed") return { ...row, cursor: PositiveIntSchema.parse(last.cursor + 1) };
      if (damage === "before failure" && fact.kind === "claimed") {
        return { ...row, fact: { ...fact, at: IsoInstantSchema.parse("1999-01-01T00:00:00.000Z") } };
      }
      if (!("execution" in fact) || !fact.execution.includes("/extract#")) return row;
      if (damage === "before claim cursor") return row;
      const late = damage === "after termination" || damage === "reversed" && fact.kind === "step-started";
      return { ...row, fact: { ...fact, at: IsoInstantSchema.parse(late ? "2099-01-01T00:00:00.000Z" : "2000-01-01T00:00:00.000Z") } };
    }).sort((a, b) => a.cursor - b.cursor);
    const altered = { ...authority, runStateFacts: { ...runStateFacts,
      list: (id: string) => id === page.envelope.runId ? damaged : runStateFacts.list(id) } };
    const refusal = { reason: "illegal-transition", message: "Page 1 has no confirmed reading · Rerun" };
    assert.partialDeepStrictEqual(admitStandaloneOcrRetry(altered, page, f.resolve, f.verifyOcrRerunPdf), refusal);
    assert.partialDeepStrictEqual(standaloneOcrRetryRefusal(altered, source, f.resolve), refusal);
    assert.equal(f.ocrCalls(), 0);
  });

it.each(["artifact-deletion-custody-changed", "storage unavailable"])("propagates %s during Retry proof", async message => {
  const { f, page, authority } = await failedSibling("changed PDF");
  const fault = new Error(message);
  const verify = () => { throw fault; };
  assert.throws(() => admitStandaloneOcrRetry(authority, page, f.resolve, verify), error => error === fault);
  assert.equal(f.ocrCalls(), 1);
});

async function pageLane(mode: "current" | "stale" | "supersede" | "missing") {
  const { f, page, detail, projection } = await failedSibling("changed PDF");
  const { runId } = page.envelope;
  projection.rebuildFromTimeline();
  assert.ok(detail.canonical);
  const { verifyOcrRerunPdf, ...canonical } = detail.canonical;
  assert.ok(verifyOcrRerunPdf);
  const lane = { ...detail, canonical };
  const modelDetail = buildRunDetail(lane, runId);
  const panel = buildModelPanel(lane, modelDetail, detail.timeline.highWaterMark());
  const failure = panel.sections.find(section => section.section === "failure");
  assert.ok(failure?.section === "failure" && failure.payload.state === "available");
  assert.equal(modelDetail.childRetry, undefined);
  assert.equal(failure.payload.value.retry, undefined);
  const served = (value: unknown) => JSON.stringify({ state: "served", body: JSON.stringify(value) });
  const opened = Promise.withResolvers<void>();
  const calls: string[] = [];
  const host = createReadModel(message => {
    if (message.kind !== "model-open") return;
    calls.push("open");
    if (mode === "supersede" && !calls.includes("held")) {
      calls.push("held");
      opened.resolve();
      return;
    }
    const current = { ...modelDetail, rowRevision: page.version + (mode === "stale" ? 1 : 0), header: { ...modelDetail.header, title: "Lane title" } };
    const body = served(message.key.startsWith("run-detail:") ? current : { ...panel, detail: current });
    host.publish({ state: "live", seq: message.request, acknowledged: message.request, removed: [], views: [{ key: message.key, pinned: true, body }] });
  });
  const lanes: DashboardReadLanes = {
    ready: Promise.resolve(), ...(mode === "missing" ? {} : { model: host.readModel }),
    close: async () => {}, status: () => assert.fail("Unexpected lane status"),
    async read(_definition, args, options) {
      assert.deepEqual(args, { kind: "section", runId, section: "failure" });
      assert.deepEqual(options?.slot, { subscriberId: "tab", slot: `run-section:failure:${runId}` });
      calls.push("failure");
      return { body: served(failure), cached: false, beginSeq: 1, position: { source: "synthetic", schemaVersion: 1, schemaCookie: 1,
        authorityGeneration: 1, changeLogSeq: 1, timelineThrough: 1, processRevision: 1, validUntil: null } };
    },
  };
  const deps = { ...detail, operatorName: () => undefined, canonical: { ...canonical,
    verifyOcrRerunPdf: (ref: Parameters<typeof verifyOcrRerunPdf>[0]) => { calls.push("pdf"); verifyOcrRerunPdf(ref); } } };
  bindRunDetailReadLane(deps, lanes, runDetailLane, async ids => { assert.deepEqual(ids, [runId]); calls.push("flush"); });
  return { deps, calls, runId, opened, page, f, local: { ...deps } };
}

function assertDetailRetry(detail: RunDetailWire | undefined, page: RunRecord, available: boolean) {
  assert.equal(detail?.header.title, "Lane title");
  assert.equal(detail?.childRetry?.expectedVersion, available ? page.version : undefined);
  assert.equal(detail?.decision?.type, available ? "member-failed" : undefined);
}

function assertFailureRetry(section: RunDetailSectionResponse | undefined, page: RunRecord, available: boolean) {
  assert.ok(section?.section === "failure" && section.payload.state === "available");
  const { retry, decision } = section.payload.value;
  assert.equal(retry?.expectedVersion, available ? page.version : undefined);
  assert.equal(decision?.options.some(option => option.id === "retry"), available);
}

it.each(["detail", "failure", "panel", "batch"] as const)("uses one original PDF proof after the %s lane read", async kind => {
  const { deps, calls, runId, page, f } = await pageLane("current");
  const signal = new AbortController().signal;
  for (const available of [true, false]) {
    calls.length = 0;
    if (!available) {
      const { artifact } = f.upload;
      writeFileSync(join(f.admission.artifactRoot, `${artifact.sha256}.artifact`),
        JSON.stringify({ ref: artifact, payloadBase64: Buffer.alloc(artifact.bytes, 65).toString("base64") }));
    }
    const panel = kind === "panel" ? await readRunPanel(deps, runId, signal)
      : kind === "batch" ? (await readRunPanels(deps, [runId], signal, "tab"))[0] : undefined;
    if (kind !== "failure") {
      const detail = kind === "detail" ? RunDetailWireSchema.parse(JSON.parse(await readRunDetailBody(deps, runId, signal, "tab"))) : panel?.detail;
      assertDetailRetry(detail, page, available);
    }
    if (kind !== "detail") {
      const section = kind === "failure" ? RunDetailSectionResponseSchema.parse(JSON.parse(await readRunSectionBody(deps, runId, "failure", { signal, tab: "tab" })))
        : panel?.sections.find(value => value.section === "failure");
      assertFailureRetry(section, page, available);
    }
    assert.deepEqual(calls, ["flush", kind === "failure" ? "failure" : "open", "pdf"]);
  }
});

it.each(["stale", "missing"] as const)("refuses a %s page model before attaching Retry", async mode => {
  const { deps, calls, runId } = await pageLane(mode);
  const signal = new AbortController().signal;
  await assert.rejects(readRunDetailBody(deps, runId, signal), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  await assert.rejects(readRunPanel(deps, runId, signal), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  await assert.rejects(readRunPanels(deps, [runId], signal), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  assert.equal(calls.includes("pdf"), false);
});

it("supersedes an older failed page detail before verifying the PDF", async () => {
  const { deps, calls, runId, opened } = await pageLane("supersede");
  const read = () => readRunDetailBody(deps, runId, new AbortController().signal, "tab");
  const first = read();
  await Promise.race([first, opened.promise]);
  const rejected = assert.rejects(first, ReadSupersededError);
  const latest = await read();
  await rejected;
  assert.ok(RunDetailWireSchema.parse(JSON.parse(latest)).childRetry);
  assert.deepEqual(calls, ["flush", "open", "held", "flush", "open", "pdf"]);
});

it("uses a single page proof for both local panel decisions without a bound lane", async () => {
  const { local, runId, calls, page } = await pageLane("current");
  const panel = await readRunPanel(local, runId, new AbortController().signal);
  assert.equal(panel.detail.childRetry?.expectedVersion, page.version);
  const section = panel.sections.find(value => value.section === "failure");
  assert.ok(section?.section === "failure" && section.payload.state === "available");
  assert.equal(section.payload.value.retry?.expectedVersion, page.version);
  assert.deepEqual(calls, ["pdf"]);
});

it.each(["detail", "failure"] as const)("stops an aborted page %s before proof", async kind => {
  const { deps, calls, runId } = await pageLane("current");
  const signal = AbortSignal.abort();
  await assert.rejects(kind === "detail" ? readRunDetailBody(deps, runId, signal) : readRunSectionBody(deps, runId, "failure", { signal }),
    { name: "AbortError" });
  assert.deepEqual(calls, []);
});
