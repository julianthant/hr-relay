import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { buildReceiptFailureSection } from "../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { readMemberFiling } from "../../../../src/backend/runs/queries/emergency-contact-filing-presentation.js";
import { RunContinuationRefusedError } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { RunContinuationSchema } from "../../../../src/models/run/continuation.js";
import { emergencyContactModule } from "../../../support/helpers/registered-workflows.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { queueScopeWorkflow } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { queueMemberRollup, queueMemberStatus } from "../../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { approvedEmergencyContact, contactEffect } from "../../../../src/rules/ucpath/emergency-contact.js";
import contactPage from "../../../support/fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };

const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(world.releaseTemplates);
const signal = () => new AbortController().signal;
type World = Awaited<ReturnType<typeof world.startWithSteps>>;

function served(f: World) {
  const deps = { database: f.database, reader: f.canonical.lifecycle, stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } };
  const projection = createOperatorProjection(deps);
  projection.rebuildFromTimeline();
  const descriptors = ["emergency-contact", "emergency-contact-member", "onbase"].flatMap(id => f.resolve(id) ?? []);
  const trust = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors });
  const detailDeps = createOperatorRunDetail({ database: f.database, projection, runReader: f.canonical.lifecycle, stateRoot: f.admission.stateRoot, trust,
    canonical: { database: f.database, reader: f.canonical.lifecycle, descriptors: { resolve: f.resolve } } });
  const root = () => f.current();
  const rootDay = () => searchPartitionDay(new Date(root().envelope.enqueuedAt));
  const row = (projected = projection) => {
    const surface = projected.buildDashboardDayWire(rootDay()).queueSurfaces.find(candidate => candidate.runId === root().envelope.runId);
    assert.ok(surface?.surfaceKind === "operation" && surface.recordMembers);
    return surface;
  };
  const member = (memberId: string, projected = projection) => {
    const found = row(projected).recordMembers?.members.find(record => record.kind === "record" && record.target.runId === memberId);
    assert.ok(found?.kind === "record");
    return found;
  };
  const failure = (runId: string) => {
    const section = buildReceiptFailureSection(detailDeps, runId, "failure");
    assert.ok(section.section === "failure" && section.payload.state === "available", JSON.stringify(section));
    return section.payload.value;
  };
  return { projection, row, member, detail: (runId: string) => buildRunDetail(detailDeps, runId), failure,
    fresh: () => served(f).projection, rootDay };
}

const failedFiling = (f: World): RunRecord & { envelope: { parent: NonNullable<RunRecord["envelope"]["parent"]> } } => {
  const filing = f.children().flatMap(member => f.database.authority.runs.listChildren(member.envelope.runId))
    .find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(filing?.envelope.parent);
  return filing as RunRecord & { envelope: { parent: NonNullable<RunRecord["envelope"]["parent"]> } };
};

async function settle(f: World) {
  for (let step = 0; f.current().lifecycle.state !== "terminal"; step++) {
    assert.ok(step < 12, "the batch must settle");
    await f.raw.step(f.parentRun, signal());
  }
}

async function startBatch(dryRun = false) {
  const f = await world.startWithSteps({ selectedStepKeys: emergencyContactModule.descriptor.timeline.map(({ key }) => key) }, { dryRun });
  f.filing.next.unavailable = 1;
  return f;
}

async function finishedRetry() {
  const f = await startBatch();
  await settle(f);
  const view = served(f), filing = failedFiling(f), memberId = filing.envelope.parent.runId;
  const before = { row: view.row(), receipt: f.database.authority.runResults.get(f.current().envelope.runId) };
  f.clock.advanceWall(86_400_000);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", filing)).state, "applied");
  const replacement = f.database.authority.runs.listChildren(memberId).find(run => run.envelope.retryOf === filing.envelope.runId);
  assert.ok(replacement);
  return { f, view, filing, memberId, replacement, before };
}

async function endFiling(outcome: "failed" | "interrupted", saved: boolean) {
  const { f, view, memberId, replacement } = await finishedRetry();
  const runId = replacement.envelope.runId;
  if (outcome === "failed") {
    f.control.failAfterSave = saved;
    f.filing.next.unavailable = saved ? 0 : 1;
    await f.raw.step(f.parentRun, signal());
  } else {
    const workflow = f.parentRun.envelope.workflow;
    const { workerId } = testWorkerLifetime(f.database, workflow, 1);
    if (saved) {
      const controller = new AbortController();
      f.hooks.onTransactionSettled = () => controller.abort();
      const step = await f.raw.step(f.parentRun, controller.signal);
      assert.equal(step.outcome.state, "abandoned");
    } else {
      const claimed = requireLifecycleApplied(f.canonical.lifecycle.claimNext({
        commandId: randomUUID(), workflow, workerId, runtimeConfig: selectRunRuntime(f.database.authority),
      }));
      assert.equal(claimed.envelope.runId, runId);
    }
    const run = f.current(runId);
    const now = f.clock.now().toISOString();
    const result = f.database.authority.runs.transition({ runId, expectedVersion: run.version, now,
      claim: { workerId, claimGeneration: run.claimGeneration }, lifecycle: { state: "terminal", outcome, endedAt: now } });
    assert.equal(result.state, "applied");
  }
  const intents = f.database.authority.writeIntents.listByRun(runId);
  assert.equal(intents.some(intent => intent.status === "committed" && intent.completionProof !== undefined), saved);
  view.projection.refreshRun(runId);
  const member = view.member(memberId);
  assert.equal(member.filing?.current.runId, runId);
  assert.equal(member.filing.current.status, outcome);
  assert.equal(member.filing.current.section, "logs");
  return { member, row: view.row(), detail: view.detail(runId) };
}

describe("Emergency Contact filing presentation", () => {
  beforeAll(() => world.prepareStartProfile());
  afterAll(() => world.releaseSources());

  it("shows an open batch's filing failure and its Logs link beside the Save without offering Retry", async () => {
    const f = await startBatch();
    while (f.children().every(member => member.lifecycle.state !== "terminal")) await f.raw.step(f.parentRun, signal());
    const filing = failedFiling(f), memberId = filing.envelope.parent.runId;
    assert.notEqual(f.current().lifecycle.state, "terminal");
    assert.ok(f.children().some(member => member.lifecycle.state !== "terminal"), "a sibling is still saving");
    const view = served(f);
    const row = view.row(), member = view.member(memberId);
    assert.notEqual(row.status, "done");
    assert.notEqual(row.outcome?.label, "Done with a filing exception");
    assert.equal(member.target.runId, memberId);
    assert.equal(member.filing?.state, "failed");
    assert.equal(member.filing.current.runId, filing.envelope.runId);
    assert.ok(member.childRunIds.includes(filing.envelope.runId));
    assert.equal(view.detail(filing.envelope.runId).childRetry, undefined);
    assert.equal(view.failure(filing.envelope.runId).retry, undefined);
  });

  it("serves the queued retry after a reload and an authority ingest on its own day, then the filed settlement", async () => {
    const { f, view, filing, memberId, replacement, before } = await finishedRetry();
    const day2 = searchPartitionDay(new Date(replacement.envelope.enqueuedAt));
    assert.notEqual(day2, view.rootDay());
    view.projection.ingestAuthority();
    const reloaded = view.fresh();
    for (const projected of [view.projection, reloaded]) {
      assert.equal(view.member(memberId, projected).filing?.state, "retry-queued");
      assert.equal(view.member(memberId, projected).filing?.current.runId, replacement.envelope.runId);
      assert.deepEqual(projected.buildDashboardDayWire(view.rootDay()).statusCounts, view.projection.buildDashboardDayWire(view.rootDay()).statusCounts);
      assert.ok(!projected.buildDashboardDayWire(day2).statusCounts.some(({ status, count }) => ["queued", "running"].includes(status) && count > 0));
      const surfaces = projected.buildDashboardDayWire(day2).queueSurfaces, attempt = surfaces.find(surface => surface.runId === replacement.envelope.runId);
      assert.ok(attempt && !surfaces.some(surface => surface.runId === memberId));
      assert.deepEqual(attempt.parent?.filing, { rootWorkflowId: "emergency-contact" });
      assert.equal(queueScopeWorkflow(attempt, surfaces), "emergency-contact");
    }

    const stepped = await f.raw.step(f.parentRun, signal());
    assert.equal(stepped.run.envelope.runId, replacement.envelope.runId);
    assert.equal(stepped.outcome.state, "done");
    view.projection.refreshRun(replacement.envelope.runId);
    const settled = view.member(memberId), row = view.row();
    assert.equal(settled.filing?.state, "filed");
    assert.equal(settled.filing.current.runId, replacement.envelope.runId);
    assert.ok([filing.envelope.runId, replacement.envelope.runId].every(id => settled.childRunIds.includes(id)));
    assert.notEqual(row.outcome?.label, "Done with a filing exception");
    assert.deepEqual(row.endedAt, before.row.endedAt);
    assert.equal(row.rowRevision, before.row.rowRevision);
    assert.deepEqual(f.database.authority.runResults.get(f.current().envelope.runId), before.receipt);
    assert.equal(view.fresh().buildDashboardDayWire(view.rootDay()).queueSurfaces.find(surface => surface.runId === row.runId)?.outcome?.label, row.outcome?.label);
    const history = view.detail(replacement.envelope.runId).filingAttempts;
    assert.deepEqual(history?.attempts.map(attempt => attempt.runId), [filing.envelope.runId, replacement.envelope.runId]);
    assert.equal(history?.stopAllowed, false);
    assert.equal(view.detail(replacement.envelope.runId).childRetry, undefined);
  });

  it.each([false, true])("serves a stopped retry with Retry only when Stop landed before Import (fenced: %s)", async fenced => {
    const { f, view, memberId, replacement } = await finishedRetry();
    const stop = () => assert.equal(f.canonical.kernel.execute({ ...f.runCommand("retry", f.current(replacement.envelope.runId)), type: "cancel" }).state, "applied");
    if (fenced) f.filing.next.page = { get lostClick() { stop(); return false; } };
    else f.filing.next.onOpen = stop;
    await f.raw.step(f.parentRun, signal());
    view.projection.refreshRun(replacement.envelope.runId);
    const member = view.member(memberId), detail = view.detail(replacement.envelope.runId);
    assert.equal(member.filing?.state, fenced ? "filed-after-stop" : "cancelled");
    assert.equal(view.row().outcome?.label === "Done with a filing exception", !fenced);
    assert.equal(detail.childRetry !== undefined, !fenced);
    assert.equal(detail.filingAttempts?.stopAllowed, false);
  });

  it.each(["failed", "interrupted"] as const)("counts a %s filing with stored Import proof and offers no second Import", async outcome => {
    const { member, row, detail } = await endFiling(outcome, true);
    assert.equal(member.filing?.state, "filed-after-stop");
    assert.deepEqual(queueMemberStatus(member), { status: "done", label: "Saved" });
    assert.equal(queueMemberRollup(row, []).failed, 0);
    assert.notEqual(row.outcome?.label, "Done with a filing exception");
    assert.equal(detail.header.status, outcome);
    assert.equal(detail.childRetry, undefined);
    assert.equal(detail.filingAttempts?.stopAllowed, false);
  });

  it.each(["failed", "interrupted"] as const)("keeps a %s filing without Import proof in the exception count", async outcome => {
    const { member, row, detail } = await endFiling(outcome, false);
    assert.equal(member.filing?.state, "failed");
    assert.equal(queueMemberStatus(member).label, "Saved, OnBase failed");
    assert.equal(queueMemberRollup(row, []).failed, 1);
    assert.equal(row.outcome?.label, "Done with a filing exception");
    assert.equal(detail.childRetry !== undefined, outcome === "failed");
  });

  it("holds an uncertain retry Import for verification with neither Retry nor Stop", async () => {
    const { f, view, memberId, replacement } = await finishedRetry();
    f.filing.next.page.lostClick = true;
    await f.raw.step(f.parentRun, signal());
    assert.equal(f.current(replacement.envelope.runId).lifecycle.state, "parked-write");
    view.projection.refreshRun(replacement.envelope.runId);
    assert.equal(view.member(memberId).filing?.state, "verification");
    const detail = view.detail(replacement.envelope.runId);
    assert.equal(detail.childRetry, undefined);
    assert.equal(detail.filingAttempts?.stopAllowed, false);
  });

  it.each([true, false])("serves a continuation member the filing its source delegated and refuses a slot it does not own (continues the source: %s)", async continues => {
    const f = await startBatch();
    await settle(f);
    const filing = failedFiling(f), source = f.current(filing.envelope.parent.runId), authority = f.database.authority;
    const continued = continues ? source.envelope.runId : RunIdSchema.parse(randomUUID());
    const member = { ...source, envelope: { ...source.envelope, runId: RunIdSchema.parse(randomUUID()), continuation: RunContinuationSchema.parse({
      sources: [{ runId: continued, version: source.version, attempt: source.envelope.attempt, identityDigest: "a".repeat(64) }], checkpoints: [], gates: [] }) } };
    const repositories = { ...authority, dependencies: { ...authority.dependencies,
      groups: (runId, selection) => authority.dependencies.groups(runId === member.envelope.runId ? source.envelope.runId : runId, selection),
    } } satisfies typeof authority;
    const read = () => f.database.withAuthorityReadSnapshot(() => readMemberFiling(repositories, member));
    if (!continues) {
      assert.throws(read, (error: unknown) => error instanceof RunContinuationRefusedError && /filing-slot-owner-mismatch/u.test(error.message));
      return;
    }
    const inherited = read();
    assert.equal(inherited?.filing.state, "failed");
    assert.equal(inherited.filing.current.runId, filing.envelope.runId);
    assert.deepEqual(inherited.history, [filing.envelope.runId]);
  });

  it("keeps a legacy held member's Save Logs apart from the filing attempt link", async () => {
    const f = await world.fixture({ failures: 0, filingFailures: 1 });
    const filing = failedFiling(f), memberId = filing.envelope.parent.runId;
    const held = served(f).member(memberId);
    assert.equal(held.target.section, "logs");
    assert.equal(held.filing?.state, "failed");
    assert.equal(held.filing.current.runId, filing.envelope.runId);
    assert.equal(f.canonical.kernel.execute(f.runCommand("retry", filing)).state, "applied");
    const replacement = f.database.authority.runs.listChildren(memberId).find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(replacement);
    const retrying = served(f).member(memberId);
    assert.equal(retrying.target.runId, memberId);
    assert.equal(retrying.filing?.current.runId, replacement.envelope.runId);
  });

  it("keeps legacy retry history without serving the post-finish Stop policy", async () => {
    const f = await world.fixture({ failures: 0, filingFailures: 1 });
    const filing = failedFiling(f);
    assert.notEqual(f.current().lifecycle.state, "terminal");
    assert.equal(f.canonical.kernel.execute(f.runCommand("retry", filing)).state, "applied");
    const replacement = f.database.authority.runs.listChildren(filing.envelope.parent.runId)
      .find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(replacement?.envelope.continuation);
    const attempts = served(f).detail(replacement.envelope.runId).filingAttempts;
    assert.deepEqual(attempts?.attempts.map(attempt => attempt.runId), [filing.envelope.runId, replacement.envelope.runId]);
    assert.equal(attempts?.stopAllowed, undefined);
  });

  it("withholds post-finish Retry from a failed filing whose Save was only previewed", async () => {
    const f = await startBatch(true);
    await settle(f);
    const view = served(f), filing = failedFiling(f);
    const member = view.member(filing.envelope.parent.runId);
    assert.equal(member.filing?.saveLabel, "Save previewed");
    assert.equal(member.filing.state, "failed");
    assert.equal(view.detail(filing.envelope.runId).childRetry, undefined);
    assert.equal(view.failure(filing.envelope.runId).retry, undefined);
  });

  it("leaves a dry run's omitted Save unlabelled beside its filing preview", async () => {
    const f = await world.startWithSteps({ selectedStepKeys: emergencyContactModule.descriptor.timeline.map(({ key }) => key),
      stepOmissions: [{ workflow: "emergency-contact-member", step: "contact-preview", facts: {} }] }, { dryRun: true });
    await settle(f);
    const view = served(f), members = f.children();
    assert.equal(members.length, 2);
    for (const { envelope: { runId } } of members) {
      const member = view.member(runId);
      assert.equal(member.filing?.state, "previewed");
      assert.equal(member.filing.saveLabel, undefined);
    }
  });

  it("serves a stopped dry-run batch's day after a member delegated its filing", async () => {
    const f = await startBatch(true);
    const delegated = () => f.children().some(member => f.database.authority.runs.listChildren(member.envelope.runId).length > 0);
    for (let step = 0; !delegated(); step++) {
      assert.ok(step < 12, "a member must delegate its filing");
      await f.raw.step(f.parentRun, signal());
    }
    assert.equal(f.canonical.kernel.execute({ ...f.runCommand("retry", f.current()), type: "cancel" }).state, "applied");
    await settle(f);
    assert.ok(f.children().some(member => member.lifecycle.state === "terminal" && member.lifecycle.outcome === "cancelled"));
    const filed = served(f).row().recordMembers?.members.flatMap(member => member.kind === "record" && member.filing !== undefined ? [member.filing] : []);
    assert.ok(filed !== undefined && filed.length > 0);
    assert.deepEqual(filed.map(filing => filing.saveLabel), filed.map(() => undefined));
  });

  it("withholds post-finish Retry from an already-present contact while its saved sibling keeps it", async () => {
    const f = await startBatch();
    const review = f.database.authority.ocrReviews.latest(f.run.envelope.runId);
    const record = review?.records.find(candidate => candidate.assertedEid === "10800001");
    assert.ok(record);
    const input = approvedEmergencyContact(record), desired = contactEffect(input);
    const rows = UcpathContactPageSnapshotSchema.parse(contactPage.page).rows;
    rows[0] = { ...rows[0], primary: false };
    rows[1] = { rowIndex: 1, name: desired.name, relationship: desired.relationship, primary: true, phone: desired.phone ?? "",
      sameAddressAsEmployee: false, address: desired.address.kind === "explicit" ? { ...desired.address.fields, country: "United States" } : null };
    f.persistence.set(input.emplId, createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({ ...contactPage.page,
      displayedEid: input.emplId, displayedName: input.expectedName, rows }), () => f.clock.now().toISOString()));
    f.filing.next.unavailable = 2;
    await settle(f);
    const view = served(f);
    const filings = f.children().map(member => {
      const [filing] = f.database.authority.runs.listChildren(member.envelope.runId);
      assert.ok(filing);
      return { member: view.member(member.envelope.runId), filing };
    });
    assert.deepEqual(filings.map(({ member }) => [member.filing?.saveLabel, member.filing?.state]).sort(),
      [["Already present", "failed"], ["Saved", "failed"]]);
    for (const { member, filing } of filings) {
      assert.equal(view.detail(filing.envelope.runId).childRetry !== undefined, member.filing?.saveLabel === "Saved");
      assert.equal(view.failure(filing.envelope.runId).retry, undefined);
    }
  });
});
