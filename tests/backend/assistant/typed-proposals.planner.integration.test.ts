import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PDFDocument } from "@cantoo/pdf-lib";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { assistantProposalParts, createAssistantTypedProposals, type AssistantTypedProposalPorts, type AssistantTypedProposals, type PlannedInputs } from "../../../src/backend/assistant/typed-proposals.js";
import type { AssistantToolContext } from "../../../src/backend/assistant/plugins/plugin.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { createTimelineEmitter } from "../../../src/backend/storage/events/timeline-emitter.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { deterministicPayPathOperations } from "../../../src/backend/systems/ucpath/driver/paypath-fake.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { AssistantAcceptedTurnSchema, type AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { OcrSourceUploadSchema } from "../../../src/models/ocr/review.js";
import { EmergencyContactInputSchema } from "../../../src/models/workflows/emergency-contact/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../src/models/workflows/ocr/roster.js";
import { CommandResultSchema, type CommandRequest } from "../../../src/rules/commands/commands.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { UcpathPayPathReadSchema } from "../../../src/models/ui/ucpath-paypath.js";
import { ManualScheduler, personLookupQueuedRun, recordingLogger, sessionFactoryHarness, sessionManagerFor } from "../../support/helpers/phase1f-executor-harness.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { createProfileFixtureSet } from "../../support/helpers/admission-fixture.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { createCommandKernelTestWorld, type Harness } from "../../support/helpers/backend/command-kernel-harness.js";
import { healthyDashboardPreflightReport } from "../../support/fixtures/preflight-seams.js";
import { testRunLifecycle } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { protectedSecretSource } from "../../support/helpers/protected-secret-source.js";

const HOUR = 3_600_000;
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
const fixtureProfiles = createProfileFixtureSet();
const world = createCommandKernelTestWorld(fixtureProfiles.create);
afterAll(() => fixtureProfiles.close());
afterEach(async () => {
  for (const database of world.openDatabases.splice(0).reverse()) database.close();
  for (const profile of world.profiles.splice(0).reverse()) await profile.close();
  for (const root of world.roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

/** The typed-proposal owner over the real start planner, with `plannedInputs` read from the stored `StartPlanRecord` as composition supplies it. */
async function fixture({ useKernel = false, withRoster = false } = {}) {
  const served = DESCRIPTORS.filter(descriptor => ["person-lookup", "emergency-contact", "separations", "work-study"].includes(descriptor.id));
  const resolve = (id: string) => served.find(descriptor => descriptor.id === id);
  const knobs: { beforePreflight?: () => Promise<void>; duringKernelPreflight?: () => Promise<void> } = {};
  const h: Harness = await world.createHarness(undefined, { descriptors: served, ...(useKernel ? {
    assistantRevalidate: command => owner.assertEffect(command.commandId, command),
    preflight: {
      async prepare() { await knobs.duringKernelPreflight?.(); return healthyDashboardPreflightReport(h.clock); },
      assertReady() {},
      read: () => healthyDashboardPreflightReport(h.clock),
    },
  } : {}) });
  const library = createWorkbookLibraryService({ repository: h.database.authority.workbooks, clock: h.clock, sync: unexpectedWorkbookSync });
  const book = withRoster ? library.create({ name: "Synthetic roster", themes: [], hasFormulas: false,
    sheets: [{ id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
      columnBindings: OCR_ROSTER_FIELDS.map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" })),
      rows: [{ id: "header", cells: [{ value: "EID" }, { value: "Name" }] }] }] }) : undefined;
  if (book !== undefined) {
    h.database.authority.workbooks.putType({ id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: OCR_ROSTER_FIELDS, defaultWorkbookId: null });
    library.operatorOperation(book.libraryId, "fixture-roster-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null } });
  }
  const roster: NonNullable<ReturnType<NonNullable<AssistantTypedProposalPorts["pdfRoster"]>>> | undefined = book === undefined ? undefined : {
    references: [{ entry: 1, libraryId: book.libraryId, sheetId: "people", expectedVersion: library.read(book.libraryId).version,
      versionId: h.database.authority.workbooks.libraryState(book.libraryId).selectedVersionId }], names: ["Synthetic roster · People"],
  };
  const config = h.database.authority.runtimeConfig.get(); assert.ok(config);
  const planner = createStartPlanService({ authority: h.database, authorityRead: h.database, clock: h.clock, ids: h.plannerIds,
    descriptors: { resolve }, workbooks: library, planTtlMs: 600_000,
    configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId, plannedBy: "local-operator",
    protectedSecrets: protectedSecretSource({ profileName: "Synthetic Timekeeper" }) });

  const T = h.clock.now().toISOString(), storage = assistantM1HistoryFixture({ now: T, acceptedAt: T }), chat = storage.create(), table = createAssistantReferenceTable(1);
  const submitted: CommandRequest[] = [], planIds: string[] = [];
  const completed = new Map<string, RunRecord>();
  const attachments = new Map<string, NonNullable<ReturnType<AssistantTypedProposalPorts["attachment"]>>>();
  const uploaded = new Map<string, ReturnType<typeof OcrSourceUploadSchema.parse>>();
  let rosterAvailable = withRoster, pdfOperatorText = "File these as Emergency Contact. Skip OnBase.";
  const owner: AssistantTypedProposals = createAssistantTypedProposals({ store: storage.proposals(), descriptors: { resolve }, served: () => true,
    workflowChoices: () => served,
    guard: {
      runs: (workflowId, applying) => h.database.withAuthorityReadSnapshot(() => {
        const { runs, startPlans, runSessions } = h.database.authority;
        const plan = applying === undefined ? undefined : startPlans.get(applying.startPlanId);
        const consumed = plan !== undefined && plan.consumedBy?.commandId === applying?.commandId ? plan : undefined;
        return runs.listByWorkflow(workflowId).filter(run => {
          if (consumed === undefined || run.sessionId === undefined) return true;
          const origin = runSessions.get(run.sessionId)?.origin;
          return origin?.kind !== "start-plan" || origin.startPlanId !== consumed.startPlanId;
        }).map(run => completed.get(run.envelope.runId) ?? run);
      }),
      receipt: runId => h.database.authority.evidenceReceipts.findByRun(runId),
      async preflight() { await knobs.beforePreflight?.(); },
    },
    plans: { plan(request, onActiveConflict) { const wire = planner.plan(request, onActiveConflict); planIds.push(wire.startPlanId); return wire; } },
    plannedInputs: (id): PlannedInputs | undefined => { const r = h.database.authority.startPlans.get(id);
      return r && { capturedAt: r.plannedAt, runs: r.planned.map(p => ({ input: p.input, rawInput: p.rawInput, workbookReferences: p.workbookReferences })) }; },
    runs: { read: runId => ({ state: "present" as const, run: h.database.authority.runs.get(runId)
      ?? RunRecordSchema.parse(personLookupQueuedRun({ runId, itemId: randomUUID() })), disposition: "live" as const }) }, rerunValues: () => { throw new Error("unused"); },
    attachment: (_, id) => attachments.get(id),
    pdfBatch: () => attachments.size === 0 ? undefined : ({ attachments: [...attachments.keys()], operatorText: pdfOperatorText }),
    pdfRoster: () => rosterAvailable ? roster : undefined,
    ocrSources: () => ({ upload: async ({ fileName, mediaType, bytes }) => {
      const retained = uploaded.get(fileName);
      if (retained !== undefined) return retained;
      const source = OcrSourceUploadSchema.parse({ artifact: { id: randomUUID(), sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length, mediaType }, fileName, uploadedAt: T, uploadedBy: "local-operator" });
      uploaded.set(fileName, source);
      return source;
    } }),
    submit(command) {
      if (useKernel) {
        submitted.push(command);
        return h.kernel.executeStart(command);
      }
      owner.assertEffect(command.commandId, command); submitted.push(command);
      return Promise.resolve(CommandResultSchema.parse({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "run", runId: randomUUID() }] }));
    },
    browserMode: () => "headless", current: () => ({ profileId: storage.profileId(), epoch: storage.epoch() }), clock: h.clock, actorId: "local-operator" });
  const context: AssistantToolContext = { signal: new AbortController().signal, references: table, actorId: "local-operator", conversationId: chat, operatorText: "x",
    assertCurrent() {}, assertRetainedCurrent() {} };
  const tool = owner.plugin.tools.find(entry => entry.name === "propose_workflow_start"); assert.ok(tool?.kind === "proposal");
  const accept = (proposalAnswer: unknown = null, conversationId: string = chat) => {
    const accepted = storage.history.accept({ ...storage.input(conversationId), proposalAnswer: AssistantAcceptedTurnSchema.shape.proposalAnswer.parse(proposalAnswer) });
    assert.ok(accepted.state === "accepted"); return accepted;
  };
  const propose = async (prepare = () => tool.prepare({ workflow: "person-lookup", entries: ["10000001"], dryRun: false }, context), conversationId: string = chat) => {
    const source = accept(null, conversationId), draft = await prepare(), id = randomUUID();
    const parts: AssistantReplyPart[] = assistantProposalParts(draft);
    assert.ok(storage.history.settle(source, { delivery: "answered", usage, reply: { id, kind: "answer", parts, modelText: "x" } }, T));
    return owner.issue(draft, { conversationId, renderedMessageId: id, sourceMessageId: source.acceptedTurn.messageId, revision: storage.revision(conversationId) });
  };
  const answer = async (record: Awaited<ReturnType<typeof propose>>) => {
    const attempt = accept({ proposalId: record.snapshot.id, proposalRevision: record.snapshot.revision, renderedMessageId: record.snapshot.renderedMessageId,
      renderedDigest: record.snapshot.renderedDigest }, record.snapshot.conversationId);
    const reply = await owner.answer(attempt, context.signal, () => context.assertCurrent()), id = randomUUID();
    assert.ok(storage.history.settle(attempt, { delivery: "answered", usage, reply: { id, kind: "answer", parts: reply.parts, modelText: reply.modelText } }, T));
    return reply;
  };
  const results = (id: string) => storage.proposals().read(id)?.rows.map(row => row.result);
  const prepareAttachedPdf = () => tool.prepare({ workflow: "emergency-contact", dryRun: false,
    entries: [...attachments.values()].map(file => table.issue("A", file.id, file.name)) }, context);
  const proposePdf = async (count = 1, operatorText = "File these as Emergency Contact. Skip OnBase.") => {
    const messageId = randomUUID();
    pdfOperatorText = operatorText;
    attachments.clear();
    for (let index = 0; index < count; index++) {
      const id = randomUUID(), name = `scan-${String(index + 1)}.pdf`, pdf = await PDFDocument.create({ updateMetadata: false });
      pdf.addPage([100 + index, 200]);
      const bytes = await pdf.save();
      attachments.set(id, { id, name, mediaType: "application/pdf", bytes, sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length,
        conversationId: chat, messageId, ordinal: index + 1, createdAt: T, expiresAt: T });
    }
    return prepareAttachedPdf();
  };
  const prepareSeparations = (...entries: string[]) => tool.prepare({ workflow: "separations", entries, dryRun: false }, context);
  async function queue(workflowId: string, submission: object, dryRun = false) {
    const wire = planner.plan({ workflowId, submissions: [submission], dryRun, browserMode: "headless", captureBrowserScreenshots: true,
      ...(workflowId === "emergency-contact" ? { workbookReferences: roster?.references } : {}) });
    const plan = h.database.authority.startPlans.get(wire.startPlanId);
    assert.ok(plan && plan.refused.length === 0, JSON.stringify(wire.refused));
    const result = await h.kernel.executeStart(world.startCommand(plan));
    assert.ok(result.state === "applied", JSON.stringify(result));
    const run = result.affectedTargets.find(target => target.family === "run");
    assert.ok(run);
    return run.runId;
  }
  const queueSeparation = (documentNumber: string) => queue("separations", { documentNumber });
  const prepareWorkStudy = (runId: string) => tool.prepare({ workflow: "work-study", entries: [table.issue("R", runId, "Work Study run")], dryRun: false }, context);
  const markCompleted = (runId: string) => {
    const run = h.database.authority.runs.get(runId); assert.ok(run);
    const endedAt = h.clock.now().toISOString();
    const finished = RunRecordSchema.parse({ ...run, updatedAt: endedAt, lifecycle: { state: "terminal", outcome: "done", endedAt },
      version: 2, claimGeneration: 1, completion: { schemaVersion: 1, kind: "done", expectedVersion: 1, authorizedAt: endedAt,
        claim: { workerId: "scenario-worker", claimGeneration: 1 }, resultDigest: "a".repeat(64) } });
    completed.set(runId, finished);
  };
  return { h, propose, proposePdf, prepareAttachedPdf, prepareSeparations, queueSeparation, prepareWorkStudy, queue, markCompleted, answer, results, createConversation: storage.create,
    review: (include: NonNullable<Awaited<ReturnType<typeof prepareWorkStudy>>["include"]>) => propose(() => include(context.signal, () => context.assertCurrent())),
    submitted, planIds, knobs, uploads: () => uploaded.size, loseRoster: () => { rosterAvailable = false; } };
}

it("runs a proposal answered hours later against a fresh real plan whose stored inputs still match the review", async () => {
  const f = await fixture(), record = await f.propose();
  f.h.clock.advanceWall(5 * HOUR);
  await f.answer(record);
  const [row] = f.results(record.snapshot.id) ?? [];
  expect(row?.state).toBe("applied");
  expect(f.submitted).toHaveLength(1);
  const [proposed, fresh] = f.planIds; assert.ok(proposed && fresh && proposed !== fresh);
  expect(f.submitted[0]?.target).toMatchObject({ startPlanId: fresh });
});

it("requires a fresh Work Study confirmation when an included run completes", async () => {
  const f = await fixture(), emplId = "10000001";
  const earlier = await f.queue("work-study", { emplId, effectiveDate: "08/03/2026" });
  const source = await f.queue("work-study", { emplId, effectiveDate: "08/10/2026" }, true);
  const sourceRun = f.h.database.authority.runs.get(source); assert.ok(sourceRun);
  assert.equal(f.h.kernel.execute(world.runCommand("cancel", source, sourceRun.version)).state, "applied");
  const initial = await f.prepareWorkStudy(source);
  assert.equal(initial.rows.length, 0);
  assert.match(JSON.stringify(assistantProposalParts(initial)), /already queued/u);
  assert.ok(initial.include);
  const approved = await f.review(initial.include);

  f.h.clock.advanceWall(HOUR);
  f.markCompleted(earlier);
  const reply = await f.answer(approved);
  const links = reply.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(inline => inline.kind === "link" && inline.target.kind === "run"
    ? [{ runId: inline.target.runId, label: inline.label }] : []) : []);
  assert.deepEqual(links, [{ runId: earlier, label: "already completed 7/31" }]);
  assert.deepEqual(f.results(approved.snapshot.id), [{ state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null }]);
  assert.equal(f.submitted.length, 0);

  assert.ok("include" in reply && reply.include);
  const fresh = await f.review(reply.include);
  assert.equal(f.submitted.length, 0);
  await f.answer(fresh);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.results(fresh.snapshot.id)?.[0]?.state, "applied");
});

it("links the Work Study run blocking the requested date at proposal and confirmation", async () => {
  const f = await fixture(), emplId = "10000001", requested = { emplId, effectiveDate: "08/10/2026" };
  const nonblocking = await f.queue("work-study", { emplId, effectiveDate: "08/03/2026" }, true);
  const source = await f.queue("work-study", requested, true);
  const runs = f.h.database.authority.runs;
  const sourceRun = runs.get(source); assert.ok(sourceRun);
  assert.equal(f.h.kernel.execute(world.runCommand("cancel", source, sourceRun.version)).state, "applied");
  const record = await f.propose(() => f.prepareWorkStudy(source));

  f.h.clock.advanceWall(1);
  const blocker = await f.queue("work-study", requested, true);
  assert.deepEqual(runs.listByWorkflow("work-study").filter(run => run.lifecycle.state !== "terminal")
    .map(run => run.envelope.runId), [nonblocking, blocker]);
  const link = { kind: "link", target: { kind: "run", runId: blocker }, label: "already queued (dry run)" };

  const draft = await f.prepareWorkStudy(source);
  assert.deepEqual(draft.rows, []);
  const proposalLinks = assistantProposalParts(draft).flatMap(part => part.kind === "bullets" ? part.items.flat().filter(inline => inline.kind === "link") : []);
  expect(proposalLinks).toMatchObject([link]);

  const reply = await f.answer(record);
  expect(reply.parts.flatMap(part => part.kind === "text" ? part.runs.filter(inline => inline.kind === "link") : [])).toMatchObject([link]);
  assert.deepEqual(f.results(record.snapshot.id), [{ state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null }]);
  assert.equal(f.submitted.length, 0);
});

it("blocks Work Study completed between proposal and yes while its receipt is absent", async () => {
  const f = await fixture({ useKernel: true });
  const { database, clock, stateRoot } = f.h;
  const { evidenceReceipts, runs, writeIntents } = database.authority;
  const descriptor = DESCRIPTORS.find(workflow => workflow.id === "work-study"); assert.ok(descriptor);
  const input = { emplId: "10000001", effectiveDate: "08/03/2026" };
  const sourceId = await f.queue(descriptor.id, input, true);
  const source = runs.get(sourceId); assert.ok(source);
  assert.equal(f.h.kernel.execute(world.runCommand("cancel", sourceId, source.version)).state, "applied");
  const record = await f.propose(() => f.prepareWorkStudy(sourceId));
  const earlierId = await f.queue(descriptor.id, input);
  const earlier = runs.get(earlierId); assert.ok(earlier);

  const payPath = deterministicPayPathOperations({ read: UcpathPayPathReadSchema.parse({
    pageStateId: "ucpath.paypath.position-data-ready", observedAt: clock.now().toISOString(), emplId: input.emplId, displayedName: "Lee, Jordan",
    position: { effectiveDate: "07/01/2026", positionChangeReason: "", positionPool: "", positionNumber: "40012345" },
  }) });
  const sessions = await sessionManagerFor(sessionFactoryHarness({ ucpath: () => ({ ...createDeterministicUcpathPersonOrgDriver(), ...payPath }) }), clock);
  const deps = { lifecycle: testRunLifecycle(database, clock), stores: taskStoreRegistry, authority: database, sessions,
    emitter: createTimelineEmitter({ repository: database.authority.timelineEvents, clock }), clock, ids: { uuid: randomUUID },
    scheduler: new ManualScheduler(clock), taskDeadlineMs: 60_000, log: recordingLogger().log };
  const execution = canonicalChildExecution({ ...deps, descriptor, writeSequencer: createWriteSequencer({ ...deps, operator: "local-operator" }) },
    database, join(stateRoot, "state.db"), id => id === descriptor.id ? descriptor : undefined);
  try {
    const { run } = await execution.execute(earlier, new AbortController().signal);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(writeIntents.listByRun(earlierId).map(intent => intent.status), ["committed"]);
    assert.equal(evidenceReceipts.findByRun(earlierId), undefined);

    const reply = await f.answer(record);
    const links = reply.parts.flatMap(part => part.kind === "text" ? part.runs.filter(inline => inline.kind === "link") : []);
    assert.equal(links.length, 1);
    const [link] = links; assert.ok(link?.target.kind === "run");
    assert.equal(link.target.runId, earlierId);
    assert.match(link.label, /^already completed /u);
    assert.deepEqual(f.results(record.snapshot.id), [{ state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null }]);
    assert.deepEqual(f.submitted, []);
    assert.equal(runs.listByWorkflow(descriptor.id).length, 2);
    assert.equal(evidenceReceipts.findByRun(earlierId), undefined);
  } finally {
    await sessions.closeAll("worker-stop");
  }
});

it("refuses a second plan for a subject while the first start is admitted but has no run yet", async () => {
  const f = await fixture({ useKernel: true });
  const first = await f.propose(() => f.prepareSeparations("4502"));
  const second = await f.propose(() => f.prepareSeparations("4502"), f.createConversation());
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.knobs.duringKernelPreflight = async () => {
    delete f.knobs.duringKernelPreflight;
    entered.resolve();
    await release.promise;
  };
  const firstAnswer = f.answer(first);
  try {
    await Promise.race([entered.promise, firstAnswer.then(() => assert.fail("First start settled before reaching kernel preflight"))]);
    await f.answer(second);
    assert.equal(new Set(f.planIds).size, 4);
    assert.equal(f.submitted.length, 1);
    assert.deepEqual(f.h.database.authority.runs.listByWorkflow("separations"), []);
    assert.deepEqual(f.results(second.snapshot.id), [{ state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null }]);
  } finally { release.resolve(); await firstAnswer; }
  assert.equal(f.results(first.snapshot.id)?.[0]?.state, "applied", JSON.stringify(f.results(first.snapshot.id)));
  assert.equal(f.h.database.authority.runs.listByWorkflow("separations").length, 1);
});

it("audits a duplicate found after start admission as refused and links the competing run", async () => {
  const f = await fixture({ useKernel: true });
  const record = await f.propose(() => f.prepareSeparations("4502"));
  const { commands, commandAudits, runs, startPlans } = f.h.database.authority;
  let earlier: string | undefined;
  f.knobs.duringKernelPreflight = async () => {
    delete f.knobs.duringKernelPreflight;
    const [command] = f.submitted; assert.ok(command);
    assert.equal(commands.readForNotice(command.commandId)?.state, "admitted");
    earlier = await f.queueSeparation("4502");
  };

  const reply = await f.answer(record);
  const [command] = f.submitted; assert.ok(command?.family === "start" && earlier);
  assert.deepEqual(f.results(record.snapshot.id), [{ state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: command.commandId }]);
  assert.equal(commands.readForNotice(command.commandId)?.state, "refused");
  expect(commandAudits.findByCommand(command.commandId)?.result).toMatchObject({
    state: "rejected", commandId: command.commandId, code: "policy-refused",
  });
  const links = reply.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(inline => inline.kind === "link" && inline.target.kind === "run"
    ? [{ runId: inline.target.runId, label: inline.label }] : []) : []);
  assert.deepEqual(links, [{ runId: earlier, label: "already queued" }]);
  assert.ok("include" in reply && reply.include);
  assert.deepEqual(runs.listByWorkflow(command.target.workflowId).map(run => run.envelope.runId), [earlier]);
  assert.equal(startPlans.get(command.target.startPlanId)?.consumedBy, undefined);
});

it("blocks a second plan for the same PDF while the first start has no visible run", async () => {
  const f = await fixture({ useKernel: true, withRoster: true });
  const first = await f.propose(() => f.proposePdf());
  const second = await f.propose(f.prepareAttachedPdf, f.createConversation());
  const firstOperation = first.snapshot.rows[0]?.operation, secondOperation = second.snapshot.rows[0]?.operation;
  assert.ok(firstOperation?.kind === "workflow-start" && secondOperation?.kind === "workflow-start");
  const firstInput = EmergencyContactInputSchema.parse(firstOperation.submission), secondInput = EmergencyContactInputSchema.parse(secondOperation.submission);
  assert.equal(firstInput.document.sha256, secondInput.document.sha256);
  assert.notEqual(firstInput.readingId, secondInput.readingId);

  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.knobs.duringKernelPreflight = async () => {
    delete f.knobs.duringKernelPreflight;
    entered.resolve();
    await release.promise;
  };
  const starting = f.answer(first);
  try {
    await Promise.race([entered.promise, starting.then(() => assert.fail("First start did not reach kernel preflight"))]);
    const firstCommand = f.submitted[0]; assert.ok(firstCommand?.family === "start");
    assert.equal(f.h.database.authority.commands.readForNotice(firstCommand.commandId)?.state, "admitted");
    assert.deepEqual(f.h.database.authority.runs.listByWorkflow("emergency-contact"), []);
    await f.answer(second);
    const secondPlan = f.planIds.at(-1); assert.ok(secondPlan && secondPlan !== firstCommand.target.startPlanId);
    assert.equal(f.h.database.authority.startPlans.get(secondPlan)?.consumedBy, undefined);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.results(second.snapshot.id)?.[0]?.state, "refused");
    assert.deepEqual(f.h.database.authority.runs.listByWorkflow("emergency-contact"), []);
  } finally {
    release.resolve();
    await starting;
  }
  assert.equal(f.results(first.snapshot.id)?.[0]?.state, "applied");
  assert.equal(f.h.database.authority.runs.listByWorkflow("emergency-contact").length, 1);
});

it("shows the missing reference spreadsheet before any upload or plan", async () => {
  const f = await fixture();
  const draft = await f.proposePdf();
  expect(draft.rows).toHaveLength(0);
  expect(assistantProposalParts(draft)).toEqual([{ kind: "text", runs: [{ kind: "plain", text: "Choose a current reference spreadsheet in Start run." }] }]);
  expect(f.uploads()).toBe(0);
  expect(f.planIds).toHaveLength(0);
});

it("starts the whole reviewed PDF batch against the real planner and kernel with one roster and filing choice", async () => {
  const f = await fixture({ useKernel: true, withRoster: true });
  const proposal = await f.propose(() => f.proposePdf(10));
  const { snapshot } = proposal;
  assert.equal(snapshot.rows.length, 10);
  assert.equal(f.submitted.length, 0);
  const reply = await f.answer(proposal);
  const runs = f.h.database.authority.runs.listByWorkflow("emergency-contact");
  assert.equal(runs.length, 10);
  assert.equal(reply.parts.filter(part => part.kind === "session").length, 10);
  assert.equal(f.submitted.length, 10);
  assert.deepEqual(f.results(snapshot.id)?.map(row => row.state), Array.from({ length: 10 }, () => "applied"));
  const inputs = runs.map(run => EmergencyContactInputSchema.parse(run.input.parsed.value));
  assert.ok(inputs.every(input => input.onbaseFiling === "skip"));
  assert.equal(new Set(inputs.map(input => input.document.sha256)).size, 10);
  assert.ok(runs.every(run => run.input.workbookReferences?.length === 1));
});

it.each([
  ["File these as Emergency Contact. File to OnBase.", "file"],
  ["Use Emergency Contact and please don't file to OnBase.", "skip"],
])("binds a single OnBase choice to the reviewed PDF input for %s", async (operatorText, onbaseFiling) => {
  const f = await fixture({ withRoster: true });
  const { rows } = await f.proposePdf(1, operatorText);
  assert.equal(rows.length, 1);
  const operation = rows[0]?.operation;
  assert.ok(operation?.kind === "workflow-start");
  assert.equal(EmergencyContactInputSchema.parse(operation.submission).onbaseFiling, onbaseFiling);
});

it.each([
  "File these as Emergency Contact. File to OnBase. Actually, skip it.",
  "Use Emergency Contact and please file to OnBase, but instead, don't file it.",
])("asks for the OnBase choice before any upload or plan for %s", async operatorText => {
  const f = await fixture({ withRoster: true });
  const draft = await f.proposePdf(1, operatorText);
  assert.deepEqual(assistantProposalParts(draft), [{ kind: "text", runs: [{ kind: "plain", text: "Should I file to OnBase or skip OnBase?" }] }]);
  assert.equal(f.uploads(), 0);
  assert.equal(f.planIds.length, 0);
});

it("asks for the workflow when the latest message withdraws its selection", async () => {
  const f = await fixture({ withRoster: true });
  const draft = await f.proposePdf(1, "Use Emergency Contact. No Emergency Contact. File to OnBase.");
  assert.deepEqual(assistantProposalParts(draft), [{ kind: "text", runs: [{ kind: "plain", text: "Which workflow should I use for these PDFs?" }] }]);
  assert.equal(f.uploads(), 0);
});

it("refuses a reviewed PDF whose roster disappears before yes", async () => {
  const f = await fixture({ useKernel: true, withRoster: true });
  const proposal = await f.propose(() => f.proposePdf(1));
  f.loseRoster();
  await f.answer(proposal);
  assert.deepEqual(f.results(proposal.snapshot.id)?.map(row => row.state), ["refused"]);
  assert.equal(f.submitted.length, 0);
});

it("rechecks the document digest at yes even if the competing run has a different reading ID", async () => {
  const f = await fixture({ useKernel: true, withRoster: true });
  const proposal = await f.propose(() => f.proposePdf(2));
  const operation = proposal.snapshot.rows[0]?.operation;
  assert.ok(operation?.kind === "workflow-start");
  const input = EmergencyContactInputSchema.parse(operation.submission);
  const duplicate = await f.queue("emergency-contact", { ...input, readingId: randomUUID() });
  const reply = await f.answer(proposal);
  assert.equal(f.submitted.length, 1);
  assert.deepEqual(f.results(proposal.snapshot.id)?.map(row => row.state), ["refused", "applied"]);
  assert.ok(reply.parts.some(part => part.kind === "text" && part.runs.some(run => run.kind === "link" && run.target.kind === "run" && run.target.runId === duplicate)));
});

it.each(["became active during preflight", "was explicitly included"])("skips only the native conflict when a row %s", async mode => {
  const f = await fixture();
  const queued: { runId?: string } = {};
  let draft: Awaited<ReturnType<typeof f.prepareSeparations>>;
  if (mode === "became active during preflight") {
    f.knobs.beforePreflight = async () => { queued.runId = await f.queueSeparation("4502"); };
    draft = await f.prepareSeparations("4502", "4503");
  } else {
    queued.runId = await f.queueSeparation("4502");
    const initial = await f.prepareSeparations("4502", "4503");
    assert.ok(initial.include);
    draft = await initial.include(new AbortController().signal, () => {});
  }
  assert.ok(f.planIds.some(id => f.h.database.authority.startPlans.get(id)?.refused.some(row => row.code === "active-run-exists")));
  assert.equal(draft.failure, undefined);
  assert.deepEqual(draft.rows.map(row => row.display), [{ kind: "document", documentNumber: "4503" }]);
  const parts = assistantProposalParts(draft);
  assert.ok(queued.runId);
  assert.ok(parts.some(part => part.kind === "bullets" && part.items.some(row => row.some(inline =>
    inline.kind === "link" && inline.target.kind === "run" && inline.target.runId === queued.runId && inline.label === "already queued"))));
  assert.match(JSON.stringify(parts), /Reply yes to file it/u);
  assert.equal(f.submitted.length, 0);
});
