import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { ProfileSessionRefusedError } from "../../../../src/backend/profiles/profile-errors.js";
import { createStartPlanService, type StartPlanWire } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { readOcrReviewAuthority } from "../../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { inspectArtifactDeletionFile } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import type { StartPlanIngress } from "../../../../src/models/dashboard/start-plan.js";
import { RerunValuesResponseSchema } from "../../../../src/models/dashboard/rerun-values.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { SearchPersonOrgInputSchema, SearchPersonOrgOutput } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { OcrCanonicalInputSchema } from "../../../../src/models/workflows/ocr/input.js";
import { StandaloneOcrCanonicalValue, StandaloneOcrInput } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { RunCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { READING_ID, sourceFixture, submittedPage } from "../../../support/fixtures/ocr/source-pages.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { prepareReview } from "../../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { healthyCrmDriver, sessionFactoryHarness } from "../../../support/helpers/executor-sessions.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
const syntheticPdf = "%PDF-1.7\nSynthetic Standalone OCR source\n%%EOF";
const originalOcrLabel = "Example, Avery";
const rereadOcrLabel = "Example, Robin";

function nameSearch(name: string) {
  return { kind: "by-name", name, keepNonHdh: false } as const;
}

function notFound(name: string): SearchPersonOrgOutput {
  return { results: [], selection: { status: "not-found", selected: null, candidateEids: [], searchName: name } };
}

function noRosterLookupFixture() {
  const searches: ReturnType<typeof SearchPersonOrgInputSchema.parse>[] = [];
  const sessions = sessionFactoryHarness({
    ucpath: () => {
      const driver = createDeterministicUcpathPersonOrgDriver();
      return { ...driver, async searchPersonOrg(input) {
        const expected = [originalOcrLabel, rereadOcrLabel][searches.length];
        assert.ok(expected, "Unexpected extra Person Lookup search");
        assert.deepEqual(input, nameSearch(expected));
        searches.push(input);
        return notFound(expected);
      } } satisfies typeof driver;
    },
    crm: () => ({
      ...healthyCrmDriver(),
      async searchOnboardingRecords() { return []; },
    }),
  });
  return { searches, sessions };
}

function interruptBeforeDelegation({ canonical, database, clock, path, stores }: Awaited<ReturnType<typeof prepareReview>>, run: RunRecord) {
  const { workflow, runId } = run.envelope;
  const { workerId } = testAdmittedWorker(database, clock, { path, workflow, poolIndex: 1,
    browserSystems: stores.stores.flatMap(store => store.kind === "browser" ? [store.namespace] : []) });
  const claimed = requireLifecycleApplied(canonical.lifecycle.claimNext({
    commandId: randomUUID(), workflow, workerId, runtimeConfig: selectRunRuntime(database.authority),
  }));
  assert.equal(claimed.envelope.runId, runId);
  const endedAt = clock.now().toISOString();
  const interrupted = database.authority.runs.transition({ runId, expectedVersion: claimed.version, now: endedAt,
    claim: { workerId, claimGeneration: claimed.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt } });
  assert.ok(interrupted.state === "applied", `Expected interruption to apply, got ${interrupted.state}`);
  return interrupted.run;
}

type StandaloneSourceOutcome = "done" | "failed" | "cancelled" | "interrupted";

async function settleStandaloneSource(context: Awaited<ReturnType<typeof prepareReview>>, run: RunRecord,
  outcome: StandaloneSourceOutcome) {
  const { canonical, clock } = context;
  if (outcome === "cancelled") {
    assert.equal(canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
      requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
      target: { runId: run.envelope.runId, expectedVersion: run.version } }).state, "applied");
  }
  if (outcome === "interrupted") return { run: interruptBeforeDelegation(context, run), outcomes: [] };
  const signal = new AbortController().signal;
  const first = await canonical.execute(run, signal);
  return outcome === "failed" && first.run?.lifecycle.state !== "terminal" ? await canonical.execute(run, signal) : first;
}

async function standaloneSource(rosterMode: "none" | "saved", outcome: StandaloneSourceOutcome,
  ids?: { readonly uuid: () => string }) {
  const parent = workflowModuleOf("standalone-ocr");
  const [page] = sourceFixture(1).inputs;
  const { record } = submittedPage(page, rosterMode === "none" ? originalOcrLabel : "Example, Alex");
  assert.ok(record);
  const ocrProviderAvailable = () => true;
  const lookup = rosterMode === "none" && outcome === "done" ? noRosterLookupFixture() : undefined;
  const context = await prepareReview(world, { parent, ocrProviderAvailable, rosterSheets: "agreeing",
    ...(outcome === "failed" ? {} : { subscriptionAnswers: record.answers }),
    ...(lookup === undefined ? {} : { sessions: lookup.sessions }),
    ...(ids === undefined ? {} : { ids }) });
  const { canonical, sources, artifacts, rendered, workbooks, roster } = context;
  assert.ok(roster);
  const upload = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "sample.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode(syntheticPdf) });
  const image = await artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  rendered.value = { pageCount: 1, pages: [{ sourcePage: 1, image }] };
  const workbookReferences = rosterMode === "none" ? [] : ["people", "archive"].map(sheetId => ({
    entry: 1, libraryId: roster.libraryId, sheetId, expectedVersion: workbooks.read(roster.libraryId).version,
  }));
  const run = canonical.start(parent.descriptor, { document: upload.artifact, fileName: upload.fileName,
    readingId: READING_ID, formType: "emergency-contact", reading: { kind: "subscription" }, rosterMode }, { dryRun: false, workbookReferences });
  const { authority } = context.database;
  const { run: source, outcomes } = await settleStandaloneSource(context, run, outcome);
  assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.outcome === outcome, JSON.stringify({
    lifecycle: source?.lifecycle,
    outcomes: outcomes.map(outcome => outcome.state === "failed"
      ? { state: outcome.state, runId: outcome.runId, workflow: authority.runs.get(outcome.runId)?.envelope.workflow,
        code: authority.failures.get(outcome.failureId)?.code }
      : { state: outcome.state }),
  }));
  if (lookup !== undefined) assert.deepEqual(lookup.searches, [nameSearch(originalOcrLabel)]);
  const prepareNoRosterReread = () => {
    const { record: reread } = submittedPage(page, rereadOcrLabel);
    assert.ok(reread);
    Object.assign(record.answers, reread.answers);
  };
  return { ...context, parent, source, upload, image, workbookReferences, ocrProviderAvailable, lookup, prepareNoRosterReread };
}

function completedSource(rosterMode: "none" | "saved") {
  return standaloneSource(rosterMode, "done");
}

function assertNoRosterReview(context: Awaited<ReturnType<typeof completedSource>>, child: RunRecord, name: string) {
  const { database: { authority }, canonical, upload, image } = context;
  const review = readOcrReviewAuthority(authority, canonical.lifecycle, child.envelope.runId);
  assert.ok(review);
  const { seed } = review.revision;
  assert.equal(seed.review.roster, null);
  assert.deepEqual(seed.review.accounting.manifest.document, upload.artifact);
  assert.deepEqual(seed.review.accounting.manifest.pages.map(page => page.image), [image]);
  assert.deepEqual(seed.review.records.map(record => record.lookup), [{ state: "required", name, eid: null }]);
  const searches = authority.runs.listChildren(child.envelope.runId).filter(run => run.envelope.workflow === "person-lookup");
  assert.equal(searches.length, 1);
  const [search] = searches;
  assert.ok(search?.lifecycle.state === "terminal" && search.lifecycle.outcome === "done");
  assert.deepEqual(search.input.parsed.value, { mode: "search", name, keepNonHdh: false, crmCheck: true, includeCrmDates: false });
  const { workflow, itemId, runId } = search.envelope;
  const checkpoint = authority.runCheckpoints.latest(workflow, itemId, "searching", runId);
  assert.ok(checkpoint);
  assert.equal(checkpoint.runId, runId);
  assert.equal(checkpoint.attempt, search.envelope.attempt);
  assert.deepEqual(checkpoint.output.value, notFound(name));
  return search;
}

function rerunFixture(context: Awaited<ReturnType<typeof standaloneSource>>, assertCurrent?: () => void) {
  const { database, clock, canonical, resolve, parent: { descriptor }, source, admission, workbooks, ocrProviderAvailable } = context;
  const { authority } = database;
  const active = authority.runtimeConfig.get();
  assert.ok(active);
  const descriptors = { resolve };
  const verifyOcrRerunPdf = (ref: ArtifactRef) => {
    assertCurrent?.();
    inspectArtifactDeletionFile(admission, ref);
  };
  const service = createStartPlanService({ authority: database, authorityRead: database, descriptors, workbooks,
    verifyOcrRerunPdf, ocrProviderAvailable, clock, ids: { uuid: randomUUID }, planTtlMs: 600_000,
    plannedBy: LOCAL_OPERATOR_ACTOR_ID, configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId });
  const target = { runId: source.envelope.runId, expectedVersion: source.version };
  const read = (expectedVersion = target.expectedVersion) => RerunValuesResponseSchema.parse(readRerunValues(
    { reader: canonical.lifecycle, database, descriptors, verifyOcrRerunPdf }, { ...target, expectedVersion }));
  const selection = descriptor.timeline.map(step => step.key);
  const confirmation = (plan: StartPlanWire) => ({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(),
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  const confirm = (plan: StartPlanWire) => canonical.kernel.execute(confirmation(plan));
  const { roster: _roster, rosterChoice: _choice, ...input } = StandaloneOcrCanonicalValue.parse(source.input.parsed.value);
  const submission = StandaloneOcrInput.parse({ ...input, readingId: randomUUID() });
  const plan = (patch: Partial<StartPlanIngress> = {}) => service.plan({ workflowId: descriptor.id, dryRun: false,
    submissions: [submission], workbookReferences: context.workbookReferences, selectedStepKeys: selection,
    rerunSource: { ...target, intent: "rerun", selectedStepKeys: selection }, ...patch });
  return { authority, descriptor, target, read, selection, confirm, confirmation, plan, submission };
}

it("refuses native Retry of interrupted Standalone OCR before admitting work and requires continuation-backed Rerun", async () => {
  let allocatedRunIds = 0;
  const context = await standaloneSource("none", "interrupted", { uuid: () => {
    allocatedRunIds += 1;
    return randomUUID();
  } });
  const { canonical, clock, source, ocrCalls } = context;
  const { authority, descriptor, target, read, selection } = rerunFixture(context);
  const { runId, expectedVersion } = target;
  assert.equal(source.envelope.parent, undefined);
  const runtime = selectRunRuntime(authority);
  assert.equal(runtime.configFingerprint, source.envelope.configFingerprint);
  assert.equal(authority.runtimeConfig.matchesClaim(runtime), true);
  const work = () => ({
    attempts: authority.runs.listByItem({ workflow: descriptor.id, itemId: source.envelope.itemId }),
    runs: [descriptor.id, "ocr", "ocr-page"].map(workflow => authority.runs.listByWorkflow(workflow)),
    children: authority.runs.listChildren(runId),
    timeline: authority.timelineEvents.page({ runId, after: 0, limit: 1000 }),
    facts: authority.runStateFacts.list(runId),
    writes: authority.writeIntents.listByRun(runId),
    calls: ocrCalls(),
    allocatedRunIds,
  });
  const before = work();
  assert.deepEqual(before.attempts, [source]);
  assert.deepEqual(before.runs, [[source], [], []]);
  assert.deepEqual(before.children, []);
  assert.deepEqual(before.writes, []);
  assert.equal(before.calls, 0);
  for (const from of ["dashboard", "run-detail"] as const) {
    const request = RunCommandRequestSchema.parse({ commandId: randomUUID(), family: "run", type: "retry",
      source: from, requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(), target });
    const refused = canonical.kernel.execute(request);
    assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
    assert.match(refused.message, /Open Rerun to review unfinished steps/u);
    assert.deepEqual(canonical.kernel.execute(request), refused);
    const native = lifecycleCommandId("operator-retry", request.commandId);
    assert.equal(authority.lifecycleJournal.getCommand(native), undefined);
    assert.equal(authority.lifecycleJournal.findAuditByCommand(native), undefined);
    assert.deepEqual(authority.commandAudits.findByCommand(request.commandId)?.versionChanges, []);
    assert.equal(authority.runs.listByItem({ workflow: descriptor.id, itemId: source.envelope.itemId }).length, 1);
    const stale = { ...request, commandId: randomUUID(), target: { runId, expectedVersion: expectedVersion - 1 } };
    assert.partialDeepStrictEqual(canonical.kernel.execute(stale), { state: "conflict", currentVersion: expectedVersion });
    const legacy = { ...request, commandId: randomUUID(), type: "recover-run" };
    assert.throws(() => canonical.kernel.execute(legacy), /Open Rerun/u);
    assert.equal(authority.commands.get(legacy.commandId), undefined);
  }
  assert.deepEqual(work(), before);
  assert.deepEqual(read(PositiveIntSchema.parse(expectedVersion - 1)), { state: "refused", code: "source-stale" });
  const values = read();
  assert.ok(values.state === "available" && values.snapshot.source.outcome === "interrupted");
  assert.deepEqual(values.snapshot.steps.filter(step => step.state === "unfinished").map(step => step.key), selection);
  const successor = canonical.start(descriptor, undefined, { dryRun: source.envelope.dryRun, selectedStepKeys: selection,
    rerunSource: { ...target, intent: "rerun", selectedStepKeys: selection } });
  assert.partialDeepStrictEqual(successor.envelope.sourceBound?.source, target);
  assert.partialDeepStrictEqual(successor.envelope.continuation?.sources, [
    { runId, version: expectedVersion, attempt: source.envelope.attempt },
  ]);
  assert.deepEqual(successor.input.parsed.value, source.input.parsed.value);
});

it.each(["saved", "none"] as const)("reruns completed Standalone OCR with the exact %s roster mode and no release authority", async (mode) => {
  const context = await completedSource(mode);
  const { source, canonical, ocrCalls, upload, workbookReferences } = context;
  const { authority, descriptor, read, plan, confirm, target, submission } = rerunFixture(context);
  const initialCalls = ocrCalls();
  const lastUsed = authority.workbooks.lastUsed(descriptor.id);
  const wire = read();
  assert.ok(wire.state === "available" && wire.snapshot.sourceInput.state === "available");
  assert.equal(wire.snapshot.source.runId, target.runId);
  assert.equal(wire.snapshot.source.version, target.expectedVersion);
  assert.deepEqual(wire.snapshot.sourceInput.value, { ...submission, readingId: READING_ID });
  assert.deepEqual(wire.snapshot.spreadsheets ?? [], workbookReferences.map(({ libraryId, sheetId, expectedVersion }) =>
    ({ typeId: "ocr-roster", libraryId, sheetId, version: expectedVersion })));
  assert.doesNotMatch(JSON.stringify(wire), /10000001|Example, (?:Alex|Avery|Robin)|person-0|referenceDigest|worksheets/);
  const picks = wire.snapshot.spreadsheets?.map(({ typeId, libraryId, sheetId, version }) => {
    assert.ok(version !== undefined);
    return { typeId, libraryId, sheetId, expectedVersion: version, entry: 1 };
  }) ?? [];
  const reviewed = plan({ workbookReferences: picks });
  assert.deepEqual(reviewed.refused, []);
  assert.equal(ocrCalls(), initialCalls);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [source]);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  const run = authority.runs.get(singleAppliedRunId(confirm(reviewed)));
  assert.ok(run);
  assert.equal(run.envelope.sourceBound?.source.runId, target.runId);
  assert.equal(run.envelope.sourceBound?.source.expectedVersion, target.expectedVersion);
  assert.deepEqual(run.input.workbookReferences, source.input.workbookReferences);
  assert.deepEqual(authority.workbooks.lastUsed(descriptor.id), lastUsed);
  if (mode === "none") context.prepareNoRosterReread();
  const result = await canonical.execute(run, new AbortController().signal);
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  const children = authority.runs.listChildren(run.envelope.runId);
  assert.equal(children.length, 1);
  const [child] = children;
  const sourceChildren = authority.runs.listChildren(source.envelope.runId);
  assert.equal(sourceChildren.length, 1);
  const input = OcrCanonicalInputSchema.parse(child.input.parsed.value);
  assert.deepEqual(input.document, upload.artifact);
  assert.equal(input.approval, "review-only");
  if (mode === "none") {
    assert.equal(wire.snapshot.spreadsheets, undefined);
    assert.equal(input.roster, null);
    assert.equal(input.readingId, submission.readingId);
    assert.notEqual(input.readingId, READING_ID);
    assert.equal(ocrCalls(), initialCalls + 1);
    assert.deepEqual(context.lookup?.searches, [nameSearch(originalOcrLabel), nameSearch(rereadOcrLabel)]);
    const originalSearch = assertNoRosterReview(context, sourceChildren[0], originalOcrLabel);
    const rerunSearch = assertNoRosterReview(context, child, rereadOcrLabel);
    assert.notEqual(rerunSearch.envelope.runId, originalSearch.envelope.runId);
    assert.notEqual(rerunSearch.envelope.itemId, originalSearch.envelope.itemId);
  }
  for (const owner of [source, ...sourceChildren, run, child]) {
    assert.deepEqual(authority.gateResults.listByRun(owner.envelope.runId), []);
    assert.deepEqual(authority.writeIntents.listByRun(owner.envelope.runId), []);
    assert.deepEqual(authority.ocrReviews.snapshots(owner.envelope.runId), []);
  }
  assert.deepEqual(authority.runs.get(target.runId), source);
});

it("refuses the original reading identity without persisting a Rerun plan", async () => {
  const context = await completedSource("none");
  const { authority, descriptor, plan, submission } = rerunFixture(context);
  const generation = context.database.getMeta().authorityGeneration;
  assert.throws(() => plan({ submissions: [{ ...submission, readingId: READING_ID }] }),
    { code: "invalid-value", message: /reading ID was already used/u });
  assert.equal(context.database.getMeta().authorityGeneration, generation);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [context.source]);
});

it.each(["failed", "cancelled"] as const)("enforces a fresh reading at planning and confirmation for a %s Rerun source", async (outcome) => {
  const context = await standaloneSource("none", outcome);
  const { authority, descriptor, plan, confirm, submission } = rerunFixture(context);
  const generation = context.database.getMeta().authorityGeneration;
  assert.throws(() => plan({ submissions: [{ ...submission, readingId: READING_ID }] }),
    { code: "invalid-value", message: /reading ID was already used/u });
  assert.equal(context.database.getMeta().authorityGeneration, generation);

  const reviewed = plan();
  const competing = plan({ rerunSource: undefined });
  assert.deepEqual(reviewed.refused, []);
  assert.equal(reviewed.planned.length, 1);
  assert.equal(reviewed.rerun?.source.runId, context.source.envelope.runId);
  const acceptedId = singleAppliedRunId(confirm(competing));
  const refused = confirm(reviewed);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.match(refused.message, /reading ID was already used/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id).map(run => run.envelope.runId).sort(),
    [context.source.envelope.runId, acceptedId].sort());

  const fresh = plan({ submissions: [{ ...submission, readingId: randomUUID() }] });
  const freshRun = authority.runs.get(singleAppliedRunId(confirm(fresh)));
  assert.ok(freshRun);
  assert.equal(freshRun.envelope.sourceBound?.source.runId, context.source.envelope.runId);
  assert.deepEqual(authority.runs.get(context.source.envelope.runId), context.source);
});

it("refuses ordinary Start for a completed reading and accepts a fresh reading of the same PDF and form", async () => {
  const context = await completedSource("none");
  const { authority, descriptor, plan, confirm, submission } = rerunFixture(context);
  const generation = context.database.getMeta().authorityGeneration;
  assert.throws(() => plan({ rerunSource: undefined, submissions: [{ ...submission, readingId: READING_ID }] }),
    { code: "invalid-value", message: /reading ID was already used/u });
  assert.equal(context.database.getMeta().authorityGeneration, generation);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [context.source]);

  const otherForm = plan({ rerunSource: undefined, submissions: [{ ...submission, readingId: READING_ID, formType: "oath" }] });
  assert.deepEqual(otherForm.refused, []);
  assert.equal(otherForm.planned.length, 1);
  const reviewed = plan({ rerunSource: undefined });
  assert.deepEqual(reviewed.refused, []);
  const fresh = authority.runs.get(singleAppliedRunId(confirm(reviewed)));
  assert.ok(fresh);
  assert.notEqual(fresh.envelope.itemId, context.source.envelope.itemId);
  assert.equal(StandaloneOcrCanonicalValue.parse(fresh.input.parsed.value).readingId, submission.readingId);
});

it("refuses a reading identity used by another Rerun at planning and confirmation and replays the accepted command", async () => {
  const context = await completedSource("saved");
  const { canonical, source, ocrCalls } = context;
  const { authority, descriptor, plan, confirmation, confirm } = rerunFixture(context);
  const [originalChild] = authority.runs.listChildren(source.envelope.runId);
  assert.ok(originalChild);
  const originalReview = readOcrReviewAuthority(authority, canonical.lifecycle, originalChild.envelope.runId);
  assert.ok(originalReview);
  const originalPages = authority.ocrExtractions.findBySource(context.image.sha256);
  assert.equal(originalPages.length, 1);
  const initialCalls = ocrCalls();

  const first = plan();
  const competing = plan();
  const request = confirmation(first);
  const accepted = canonical.kernel.execute(request);
  const run = authority.runs.get(singleAppliedRunId(accepted));
  assert.ok(run);
  const result = await canonical.execute(run, new AbortController().signal);
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  assert.equal(ocrCalls(), initialCalls + 1);

  const refused = confirm(competing);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.match(refused.message, /reading ID was already used/u);
  assert.equal(authority.startPlans.get(competing.startPlanId)?.consumedBy, undefined);
  const generation = context.database.getMeta().authorityGeneration;
  assert.throws(plan, { code: "invalid-value", message: /reading ID was already used/u });
  assert.equal(context.database.getMeta().authorityGeneration, generation);

  const replay = canonical.kernel.execute(structuredClone(request));
  assert.equal(replay.state, "already-applied");
  assert.equal(singleAppliedRunId(replay), run.envelope.runId);
  assert.equal(authority.runs.listByWorkflow(descriptor.id).length, 2);
  assert.deepEqual(authority.runs.get(source.envelope.runId), source);
  assert.deepEqual(readOcrReviewAuthority(authority, canonical.lifecycle, originalChild.envelope.runId)?.revision, originalReview.revision);
  assert.equal(authority.ocrExtractions.findBySource(context.image.sha256).length, 2);
  assert.deepEqual(authority.ocrExtractions.get(originalPages[0].extractionId), originalPages[0]);
  assert.equal(ocrCalls(), initialCalls + 1);
});

it("refuses a different PDF, form, roster mode or ordered worksheet set and incomplete retained evidence", async () => {
  const context = await completedSource("saved");
  const { sources, source, workbookReferences, database, resolve, admission } = context;
  const { authority, descriptor, plan, submission, target } = rerunFixture(context);
  const different = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "other.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode(syntheticPdf + "\n") });
  for (const patch of [
    { submissions: [{ ...submission, document: different.artifact }] },
    { submissions: [{ ...submission, document: { ...submission.document, bytes: submission.document.bytes + 1 } }] },
    { submissions: [{ ...submission, formType: "oath" }] },
    { submissions: [{ ...submission, rosterMode: "none" }], workbookReferences: [] },
    { workbookReferences: workbookReferences.toReversed() },
    { workbookReferences: workbookReferences.slice(0, 1) },
  ]) assert.throws(() => plan(patch), { code: "invalid-value" });
  const run = { ...source, input: { ...source.input, workbookReferences: source.input.workbookReferences?.slice(0, 1) ?? [] } };
  assert.throws(() => readRerunValues({ database, descriptors: { resolve },
    reader: { read: () => ({ state: "present", disposition: "live", run }) },
    verifyOcrRerunPdf: ref => { inspectArtifactDeletionFile(admission, ref); } }, target), /delegation-root-create-binding-mismatch/u);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [source]);
});

it("requires replanning when the source or active worksheet changes after planning", async () => {
  const context = await completedSource("saved");
  const { source, clock, workbooks, workbookReferences } = context;
  const { authority, descriptor, target, selection, read, plan, confirm } = rerunFixture(context);
  const original = plan();
  assert.deepEqual(original.refused, []);
  const advanced = authority.runs.advanceRevision({ ...target, now: clock.now().toISOString() });
  assert.ok(advanced.state === "applied");
  assert.equal(advanced.run.version, source.version + 1);
  const staleSource = confirm(original);
  assert.ok(staleSource.state === "rejected" && staleSource.code === "replan-required");
  assert.deepEqual(read(), { state: "refused", code: "source-stale" });
  const rerunSource: NonNullable<StartPlanIngress["rerunSource"]> = {
    ...target, expectedVersion: advanced.run.version, intent: "rerun", selectedStepKeys: selection,
  };
  const reviewed = plan({ rerunSource });
  assert.deepEqual(reviewed.refused, []);
  const workbook = workbooks.read(workbookReferences[0].libraryId);
  const edited = structuredClone(workbook.workbook);
  edited.sheets[0].rows[1].cells[1].value = "Example, Robin";
  const current = workbooks.save(workbook.libraryId, workbook.version, edited);
  assert.equal(current.version, workbook.version + 1);
  assert.deepEqual(workbooks.read(workbook.libraryId), current);
  const staleWorkbook = confirm(reviewed);
  assert.ok(staleWorkbook.state === "rejected" && staleWorkbook.code === "replan-required");
  assert.deepEqual(read(rerunSource.expectedVersion), { state: "refused", code: "source-invalid" });
  assert.throws(() => plan({ rerunSource }), { code: "invalid-state" });
  assert.throws(() => plan({ rerunSource, workbookReferences: workbookReferences.map(pick => ({ ...pick, expectedVersion: current.version })) }),
    { code: "invalid-value" });
  for (const attempt of [original, reviewed]) assert.equal(authority.startPlans.get(attempt.startPlanId)?.consumedBy, undefined);
  assert.equal(authority.runs.listByWorkflow(descriptor.id).length, 1);
});

it("refuses a removed source workbook after the normal plan removal lock expires", async () => {
  const context = await completedSource("saved");
  const { source, clock, workbooks, workbookReferences } = context;
  const { authority, descriptor, read, plan } = rerunFixture(context);
  const reviewed = plan();
  assert.deepEqual(reviewed.refused, []);
  const { libraryId, expectedVersion } = workbookReferences[0];
  const library = authority.workbooks.libraryState(libraryId);
  const remove = () => workbooks.localLibraryAction(libraryId, { operationId: randomUUID(), expectedRevision: library.revision,
    expectedVersion, change: { kind: "remove" } }, clock.now().toISOString());

  assert.throws(remove, { code: "WORKBOOK_LIBRARY_IN_USE" });
  assert.deepEqual(authority.workbooks.libraryState(libraryId), library);
  assert.equal(workbooks.read(libraryId).version, expectedVersion);
  assert.equal(read().state, "available");
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);

  clock.setWall(new Date(reviewed.expiresAt));
  assert.equal(remove().result.removed, true);
  assert.throws(() => workbooks.read(libraryId), { code: "WORKBOOK_NOT_FOUND" });
  assert.deepEqual(read(), { state: "refused", code: "source-invalid" });
  assert.throws(plan, { code: "invalid-state" });
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [source]);
});

it.each(["done", "interrupted"] as const)("binds %s Rerun confirmation to the planning operator", async outcome => {
  const context = await standaloneSource("none", outcome);
  const { authority, descriptor, plan, confirmation, confirm } = rerunFixture(context);
  const reviewed = plan(outcome === "interrupted" ? { submissions: [] } : {});
  assert.equal(reviewed.planned.length, 1);
  const foreign = context.canonical.kernel.execute({ ...confirmation(reviewed), requestedBy: "other-actor" });
  assert.ok(foreign.state === "rejected" && foreign.code === "replan-required");
  assert.match(foreign.message, /local operator who reviewed this plan/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [context.source]);

  const successor = authority.runs.get(singleAppliedRunId(confirm(reviewed)));
  assert.ok(successor);
  assert.equal(StandaloneOcrCanonicalValue.parse(successor.input.parsed.value).document.id, context.upload.artifact.id);
  if (outcome === "interrupted") {
    assert.equal(successor.envelope.itemId, context.source.envelope.itemId);
    assert.deepEqual(successor.input.parsed, context.source.input.parsed);
  }
});

it.each(["done", "interrupted"] as const)("distinguishes corrupt and missing PDF bytes for %s Rerun", async outcome => {
  const context = await standaloneSource("none", outcome);
  const { upload, admission, source, database } = context;
  const { authority, descriptor, read, plan, confirm } = rerunFixture(context);
  const review = () => plan(outcome === "interrupted" ? { submissions: [] } : {});
  assert.equal(read().state, "available");
  const reviewed = review();
  assert.deepEqual(reviewed.refused, []);
  const file = join(admission.artifactRoot, `${upload.artifact.sha256}.artifact`);
  const generation = database.getMeta().authorityGeneration;
  writeFileSync(file, "{");
  assert.throws(() => read(), error => error instanceof Error && error.cause instanceof SyntaxError);
  assert.throws(review, /Standalone OCR evidence could not be decoded/u);
  assert.equal(database.getMeta().authorityGeneration, generation);
  assert.throws(() => confirm(reviewed), /Standalone OCR evidence could not be decoded/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [source]);

  unlinkSync(file);
  const missingGeneration = database.getMeta().authorityGeneration;
  assert.deepEqual(read(), { state: "refused", code: "source-invalid" });
  assert.throws(review, { code: "invalid-value" });
  assert.equal(database.getMeta().authorityGeneration, missingGeneration);
  const refused = confirm(reviewed);
  assert.ok(refused.state === "rejected" && refused.code === "replan-required");
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [source]);
});

it.each(["done", "interrupted"] as const)("propagates stale profile custody during %s Rerun review and planning", async outcome => {
  const context = await standaloneSource("none", outcome);
  const stale = new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  const { authority, descriptor, read, plan } = rerunFixture(context, () => { throw stale; });
  const generation = context.database.getMeta().authorityGeneration;
  assert.throws(() => read(), error => error === stale);
  assert.throws(() => plan(outcome === "interrupted" ? { submissions: [] } : {}), error => error === stale);
  assert.equal(context.database.getMeta().authorityGeneration, generation);
  assert.deepEqual(authority.runs.listByWorkflow(descriptor.id), [context.source]);
});

it.each(["failed", "cancelled"] as const)("requires the original readable PDF for a fresh Rerun of a %s reading", async outcome => {
  const context = await standaloneSource("none", outcome);
  const { admission, canonical, source, sources, upload } = context;
  const { authority, descriptor, plan, confirm, confirmation, submission } = rerunFixture(context);
  const other = await sources.upload({ actorId: LOCAL_OPERATOR_ACTOR_ID, fileName: "other.pdf",
    mediaType: "application/pdf", bytes: new TextEncoder().encode(syntheticPdf + "\n") });
  const generation = context.database.getMeta().authorityGeneration;
  for (const document of [other.artifact, { ...submission.document, bytes: submission.document.bytes + 1 }]) {
    assert.throws(() => plan({ submissions: [{ ...submission, document }] }), { code: "invalid-value" });
  }
  assert.equal(context.database.getMeta().authorityGeneration, generation);
  const accepted = confirmation(plan({ submissions: [{ ...submission, readingId: randomUUID() }] }));
  const acceptedId = singleAppliedRunId(canonical.kernel.execute(accepted));
  const reviewed = plan();
  assert.equal(reviewed.planned.length, 1);
  assert.deepEqual(reviewed.refused, []);
  const file = join(admission.artifactRoot, `${upload.artifact.sha256}.artifact`);
  const assertUnavailable = () => {
    assert.throws(plan, { code: "invalid-value" });
    const refused = confirm(reviewed);
    assert.ok(refused.state === "rejected" && refused.code === "replan-required");
    assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
    const replay = canonical.kernel.execute(structuredClone(accepted));
    assert.equal(replay.state, "already-applied");
    assert.equal(singleAppliedRunId(replay), acceptedId);
    assert.deepEqual(authority.runs.listByWorkflow(descriptor.id).map(run => run.envelope.runId).sort(),
      [source.envelope.runId, acceptedId].sort());
    assert.deepEqual(authority.runs.get(source.envelope.runId), source);
  };
  writeFileSync(file, "{");
  assert.throws(plan, /Standalone OCR evidence could not be decoded/u);
  assert.throws(() => confirm(reviewed), /Standalone OCR evidence could not be decoded/u);
  assert.equal(authority.startPlans.get(reviewed.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runs.get(source.envelope.runId), source);
  unlinkSync(file);
  assertUnavailable();
});

it.each(["failed", "cancelled"] as const)("refuses dropping the saved roster on a %s Rerun", async outcome => {
  const { plan, submission } = rerunFixture(await standaloneSource("saved", outcome));
  assert.throws(() => plan({ submissions: [{ ...submission, rosterMode: "none" }], workbookReferences: [] }), { code: "invalid-value" });
});
