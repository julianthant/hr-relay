import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { delegatedCandidateEligible } from "../../../src/backend/runs/lifecycle/run-claim-admission.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { DelegationRetryRequestSchema } from "../../../src/backend/storage/sqlite/delegation-contracts.js";
import { authorizeFinishedEmergencyContactFilingRetry } from "../../../src/backend/storage/sqlite/emergency-contact-filing-retry.js";
import { proveRetainedContactSave } from "../../../src/backend/storage/sqlite/emergency-contact-filing-retry-writes.js";
import { runLifecycleRequestFingerprint } from "../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { parseCurrentRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { DelegationPolicySchema } from "../../../src/models/workflow/delegation-policy.js";
import { terminalEvidenceResult } from "../../../src/models/run/result.js";
import { EmergencyContactInputSchema } from "../../../src/models/workflows/emergency-contact/input.js";
import { EmergencyContactMemberInputSchema } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import * as contactRules from "../../../src/rules/ucpath/emergency-contact.js";
import { approvedEmergencyContact } from "../../../src/rules/ucpath/emergency-contact.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { emergencyContactMemberWorkflow } from "../../../src/workflows/emergency-contact-member/workflow.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import * as reviewInput from "../../support/helpers/backend/ocr-review-input.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";

const world = createEmergencyContactRetryWorld();
const options = { failures: 0, filingFailures: 1 };
type Fixture = Awaited<ReturnType<typeof world.reopenTemplate>>;
let template: Awaited<ReturnType<typeof world.prepareTemplate>>;
let f: Fixture;
const signal = () => new AbortController().signal;
const command = (run: RunRecord) => f.runCommand("retry", f.current(run.envelope.runId));
const available = (run: RunRecord) => aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle,
  f.current(run.envelope.runId), f.resolve);

function activateChangedConfiguration() {
  const active = f.database.authority.runtimeConfig.get();
  assert.ok(active);
  const prior = f.database.authority.configSnapshots.get(active.configSnapshotId);
  assert.ok(prior);
  const config = { ...prior.config, actor: { ...prior.config.actor, label: "Changed fixture configuration" } };
  const configSnapshotId = randomUUID(), configFingerprint = sha256Hex(canonicalJsonStringify(config));
  f.database.withAuthorityTransaction(repositories => {
    repositories.configSnapshots.insert({ ...prior, configSnapshotId, config, fingerprint: configFingerprint });
    repositories.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
      configFingerprint, activatedAt: f.clock.now().toISOString(), configSnapshotId });
  });
}

function stoppedAncestors() {
  const root = f.current();
  const [member] = f.children();
  assert.ok(member);
  const id = member.envelope.runId;
  const [filing] = f.database.authority.runs.listChildren(id);
  assert.ok(filing);
  assert.equal(f.canonical.kernel.execute({ ...command(root), type: "cancel" }).state, "applied");
  return { member: f.current(id), root: f.current(), filing: f.current(filing.envelope.runId) };
}

function ancestorEvidence(runs: readonly RunRecord[]) {
  const authority = f.database.authority;
  return canonicalJsonStringify(runs.map(({ envelope: { runId } }) => [
    authority.runs.get(runId) ?? null, authority.runResults.getInitialSettlement(runId) ?? null,
    authority.evidenceReceipts.findByRun(runId) ?? null,
  ]));
}

function removeSaveCheckpoint(path: string, member: RunRecord) {
  using raw = new DatabaseSync(path);
  const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'run_checkpoints_owner_delete'").get()?.sql;
  assert.equal(typeof trigger, "string");
  raw.exec("BEGIN; DROP TRIGGER run_checkpoints_owner_delete");
  const removed = raw.prepare("DELETE FROM run_checkpoints WHERE run_id = ? AND node_id = 'contact-preview'")
    .run(member.envelope.runId);
  assert.equal(Number(removed.changes), 1);
  raw.exec(String(trigger));
  raw.exec("COMMIT");
}

function rewriteFilingRetry(member: RunRecord, filing: RunRecord,
  alter: (request: ReturnType<typeof DelegationRetryRequestSchema.parse>) => ReturnType<typeof DelegationRetryRequestSchema.parse>) {
  const authority = f.database.authority;
  const slot = authority.dependencies.listByParentRun(member.envelope.runId)
    .find(dependency => dependency.childRunId === filing.envelope.runId);
  assert.ok(slot);
  const id = lifecycleCommandId("delegation-retry", { dependencyId: slot.dependencyId, previousRunId: filing.envelope.runId });
  const record = authority.lifecycleJournal.getCommand(id), audit = authority.lifecycleJournal.findAuditByCommand(id);
  assert.ok(record && "kind" in record && record.kind === "run-lifecycle" && audit && "kind" in audit && audit.kind === "run-lifecycle");
  const altered = alter(DelegationRetryRequestSchema.parse(record.request));
  const changed = { ...record, request: altered, requestFingerprint: runLifecycleRequestFingerprint(record.operation, altered),
    fence: { kind: "version", expectedVersion: altered.expectedVersion } };
  const requestJson = canonicalJsonStringify(changed), auditJson = canonicalJsonStringify({ ...audit, request: changed });
  using raw = new DatabaseSync(f.path);
  const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'command_audits_immutable'").get()?.sql;
  assert.equal(typeof trigger, "string");
  raw.exec("BEGIN; DROP TRIGGER command_audits_immutable");
  assert.equal(Number(raw.prepare("UPDATE commands SET request_json = ?, request_digest = ?, outcome_json = ? WHERE id = ?")
    .run(requestJson, sha256Hex(requestJson), auditJson, id).changes), 1);
  assert.equal(Number(raw.prepare("UPDATE command_audits SET payload_json = ? WHERE command_id = ?").run(auditJson, id).changes), 1);
  raw.exec(String(trigger));
  raw.exec("COMMIT");
}

function pruneOrdinaryLogs(root: RunRecord) {
  const { database, clock, harness } = f;
  using logs = bindFixtureLogFiles(database, harness.authority.profile);
  const [worker] = database.authority.workerSlots.active(root.envelope.workflow);
  assert.ok(worker);
  const repository = database.authority.timelineEvents;
  const note = "Filing retention witness";
  createNoteTimelineWriter({ repository, clock }).emitNote({ workflow: root.envelope.workflow,
    address: { workerId: worker.workerId, spanPath: "worker" }, level: "step", message: note });
  assert.ok(logs.reader.searchStepNotes("retention witness").some(row => row.payload.kind === "note" && row.payload.note.message === note));
  repository.pruneLogs({ timelineBefore: "2099-01-01" });
  assert.deepEqual(logs.reader.searchStepNotes("retention witness"), []);
}

describe("Stop while a joined filing is held", () => {
  beforeAll(async () => {
    template = await world.prepareTemplate(options);
    await world.cleanup();
  });
  beforeEach(async () => { f = await world.reopenTemplate(template, options); });
  afterEach(world.cleanup);

  it("retries an authentic pre-Import failure after Stop without changing either ancestor", async () => {
    const { root, member, filing } = stoppedAncestors();
    for (const run of [root, member]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled");
    const before = ancestorEvidence([root, member]);
    assert.doesNotThrow(() => authorizeFinishedEmergencyContactFilingRetry(f.database.authority, filing));
    assert.equal(available(filing), true);
    const retry = command(filing);
    assert.equal(f.canonical.kernel.execute(retry).state, "applied");
    assert.equal(f.canonical.kernel.execute(retry).state, "already-applied");
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute({ ...command(root), type: "delete" }).state, "rejected");
    assert.equal(f.canonical.kernel.execute({ ...command(member), type: "delete" }).state, "rejected");

    pruneOrdinaryLogs(root);
    const snapshot = await f.snapshot();
    await world.cleanup();
    f = await world.reopenTemplate(snapshot, { ...options, memberDefinition: accountingMember });
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.equal(stepped.run.envelope.retryOf, filing.envelope.runId);
    assert.equal(stepped.outcome.state, "done");
    assert.equal(f.filing.imports(), 1);
    assert.equal(f.sessionOpens("ucpath"), 0);
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
    assert.equal(ancestorEvidence([root, member]), before);
  });

  it("refuses an old version, a foreign actor and a direct request with no operator authorization", () => {
    const { member, filing } = stoppedAncestors();
    const stale = command(filing), request = command(filing);
    const runtime = f.database.authority.runtimeConfig.get();
    assert.ok(runtime);
    assert.equal(f.canonical.kernel.execute({ ...stale, target: { ...stale.target, expectedVersion: filing.version - 1 } }).state, "conflict");
    assert.equal(f.canonical.kernel.execute({ ...command(filing), requestedBy: "foreign-operator" }).state, "rejected");
    const descriptor = f.resolve("onbase");
    assert.ok(descriptor);
    assert.throws(() => f.canonical.lifecycle.retry({
      commandId: lifecycleCommandId("operator-retry", request.commandId), runId: filing.envelope.runId, expectedVersion: filing.version,
      runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint,
        configFingerprint: runtime.configFingerprint }, sourceCommandId: request.commandId,
    }, descriptor), /delegation-retry-source-unavailable/u);
    assert.deepEqual(f.database.authority.runs.listChildren(member.envelope.runId).map(run => run.envelope.runId), [filing.envelope.runId]);
    assert.equal(available(filing), true);
  });

  it("refuses both query and command when the active configuration changes", () => {
    const { member, filing } = stoppedAncestors();
    activateChangedConfiguration();
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(f.database.authority.runs.listChildren(member.envelope.runId).length, 1);
  });

  it("runs newer Emergency Contact work while an older retry with stale configuration stays queued and explains its refusal in Logs", async () => {
    const { root, member, filing } = stoppedAncestors();
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const retry = f.database.authority.runs.listChildren(member.envelope.runId).find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(retry);
    f.clock.setWall(new Date(Date.parse(retry.createdAt) + 1000));
    activateChangedConfiguration();
    const input = EmergencyContactInputSchema.parse(root.input.parsed.value);
    const workbookReferences = root.input.workbookReferences?.map(bound => {
      const reference = parseCurrentRunWorkbookReference(bound);
      assert.ok(reference);
      const { libraryId, sheetId, expectedVersion } = reference.request;
      return { entry: 1, libraryId, sheetId, expectedVersion };
    });
    assert.ok(workbookReferences?.length);
    const other = f.raw.start(f.root.descriptor, { ...input, roster: null, readingId: randomUUID(), extractWithOcr: false,
      reading: { kind: "subscription" }, onbaseFiling: "skip" }, { dryRun: true, workbookReferences });
    assert.ok(other.createdAt > retry.createdAt);
    using logs = bindFixtureLogFiles(f.database, f.harness.authority.profile);
    const step = await f.raw.step(root, signal());
    assert.equal(step.run.envelope.runId, other.envelope.runId);
    assert.equal(step.outcome.state, "yielded-delegation");
    assert.deepEqual(f.current(retry.envelope.runId), retry);
    assert.equal(delegatedCandidateEligible(f.database.authority, retry, root.envelope.workflow, f.resolve), false);
    assert.equal(f.filing.imports(), 0);
    const reason = "finished-emergency-contact-filing-runtime-mismatch";
    assert.equal(logs.reader.searchStepNotes(reason, retry.envelope.runId).length, 1);
    assert.deepEqual(logs.reader.searchStepNotes(reason, other.envelope.runId), []);
  });

  it("refuses a settled filing whose member no longer has its verified Save checkpoint", () => {
    const { member, filing } = stoppedAncestors();
    removeSaveCheckpoint(f.path, member);
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(f.database.authority.runs.listChildren(member.envelope.runId).length, 1);
    assert.equal(f.filing.imports(), 0);
  });

  it.each(["country", "phone"] as const)("refuses filing retry when the %s differs from the retained Save", field => {
    const { member } = stoppedAncestors();
    const repositories = f.database.authority;
    const result = repositories.runResults.get(member.envelope.runId);
    assert.ok(result);
    const contact = approvedEmergencyContact(EmergencyContactMemberInputSchema.parse(member.input.parsed.value).record);
    const { address } = contact.contact;
    assert.ok(address.kind === "explicit");
    assert.equal(address.fields.country, "United States");
    assert.doesNotThrow(() => proveRetainedContactSave(repositories, { run: member, result }, contact));
    const changed = field === "country"
      ? { ...contact.contact, address: { ...address, fields: { ...address.fields, country: "Canada" } } }
      : { ...contact.contact, cellPhone: "2025550198" };
    assert.throws(() => proveRetainedContactSave(repositories, { run: member, result }, { ...contact, contact: changed }),
      /finished-emergency-contact-filing-save-binding-mismatch/u);
    assert.equal(f.filing.imports(), 0);
  });

  it("holds retained Save evidence when the approval has no country, changes address choice or identifies another employee", () => {
    const { member } = stoppedAncestors();
    const repositories = f.database.authority;
    const result = repositories.runResults.get(member.envelope.runId);
    assert.ok(result);
    const approved = approvedEmergencyContact(EmergencyContactMemberInputSchema.parse(member.input.parsed.value).record);
    const { address } = approved.contact;
    assert.ok(address.kind === "explicit");
    const alternatives: (typeof approved)[] = [
      { ...approved, contact: { ...approved.contact, address: { ...address, fields: { ...address.fields, country: null } } } },
      { ...approved, contact: { ...approved.contact, address: { ...address, kind: "same-as-employee" } } },
      { ...approved, emplId: approvedEmergencyContact(EmergencyContactMemberInputSchema.parse(f.children()[1]?.input.parsed.value).record).emplId },
    ];
    for (const alternative of alternatives) {
      assert.throws(() => proveRetainedContactSave(repositories, { run: member, result }, alternative),
        /finished-emergency-contact-filing-save-binding-mismatch/u);
    }
    assert.equal(f.filing.imports(), 0);
  });

  it("leaves a queued filing visible when its retained Save proof disappears before cold claim", async () => {
    const { member, filing } = stoppedAncestors();
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const successor = f.database.authority.runs.listChildren(member.envelope.runId).find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(successor);
    const snapshot = await f.snapshot();
    await world.cleanup();
    f = await world.reopenTemplate(snapshot, options);
    removeSaveCheckpoint(f.path, member);
    await assert.rejects(f.raw.step(f.parentRun, signal()), (error: unknown) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.equal(error.cause.message, "confirmed-history-checkpoint-missing");
      return true;
    });
    assert.equal(f.current(successor.envelope.runId).lifecycle.state, "queued");
    assert.equal(f.filing.imports(), 0);
  });

  it("rejects a digest-valid scoped journal that substitutes the batch settlement for the filing", async () => {
    const { member, filing } = stoppedAncestors();
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const successor = f.database.authority.runs.listChildren(member.envelope.runId).find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(successor);
    rewriteFilingRetry(member, filing, request => {
      assert.ok(request.scope);
      return { ...request, scope: { ...request.scope, source: request.scope.root } };
    });
    using logs = bindFixtureLogFiles(f.database, f.harness.authority.profile);
    await assert.rejects(f.raw.step(f.parentRun, signal()), (error: unknown) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.match(error.cause.message, /"reason":"none-eligible"/u);
      return true;
    });
    assert.equal(logs.reader.searchStepNotes("finished-emergency-contact-filing-retry-scope-drifted", successor.envelope.runId).length, 1);
    assert.equal(f.current(successor.envelope.runId).lifecycle.state, "queued");
    assert.equal(f.filing.imports(), 0);
  });

  it("refuses another Retry when a historical retry journal skips its settled dependency version", async () => {
    const { member, filing } = stoppedAncestors();
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    f.filing.next.unavailable = 1;
    const step = await f.raw.step(f.parentRun, signal());
    assert.equal(step.run.envelope.retryOf, filing.envelope.runId);
    assert.equal(step.outcome.state, "failed");
    assert.equal(available(step.run), true);
    rewriteFilingRetry(member, filing, request => DelegationRetryRequestSchema.parse({
      ...request, expectedVersion: request.expectedVersion + 1,
    }));
    assert.equal(available(step.run), false);
    const refused = f.canonical.kernel.execute(command(step.run));
    assert.ok(refused.state === "rejected");
    assert.equal(refused.code, "RUN_CONTINUATION_REFUSED");
    assert.equal(f.filing.imports(), 0);
  });

  it("holds an UNKNOWN Import on the scoped attempt, refuses a second Retry, and keeps the question after Cancel", async () => {
    const { root, member, filing } = stoppedAncestors();
    const before = ancestorEvidence([root, member]);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    f.filing.next.page.lostClick = true;
    const stepped = await f.raw.step(f.parentRun, signal());
    const current = f.current(stepped.run.envelope.runId);
    assert.equal(current.lifecycle.state, "parked-write");
    assert.equal(current.envelope.retryOf, filing.envelope.runId);
    assert.equal(current.envelope.workflow, "onbase");
    const intents = f.database.authority.writeIntents.listByRun(current.envelope.runId);
    assert.equal(intents.length, 1);
    const original = intents[0];
    assert.ok(original?.status === "parked");
    assert.equal(original.runId, current.envelope.runId);
    assert.equal(f.database.authority.runResults.get(current.envelope.runId), undefined);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(member.envelope.runId).filter(intent => intent.status === "parked"), []);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(root.envelope.runId).filter(intent => intent.status === "parked"), []);
    assert.equal(available(current), false);
    assert.equal(f.canonical.kernel.execute(command(current)).state, "rejected");
    assert.equal(f.canonical.kernel.execute({ ...command(current), type: "cancel" }).state, "applied");
    const cancelled = f.current(current.envelope.runId);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
    const filingResult = f.database.authority.runResults.get(cancelled.envelope.runId);
    assert.ok(filingResult);
    const filingEvidence = terminalEvidenceResult(filingResult);
    assert.ok(filingEvidence?.kind === "lifecycle-evidence");
    assert.equal(filingEvidence.outcome, "cancelled");
    assert.equal(f.filing.imports(), 1);
    assert.equal(ancestorEvidence([root, member]), before);
    assert.deepEqual(f.database.authority.writeIntents.get(original.writeIntentId), original);
    await assert.rejects(f.raw.step(f.parentRun, signal()), (error: unknown) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.match(error.cause.message, /"reason":"none-eligible"/u);
      return true;
    });
    const endedRoot = f.current(root.envelope.runId);
    const endedMember = f.current(member.envelope.runId);
    const endedFiling = f.current(cancelled.envelope.runId);
    assert.ok(endedRoot.lifecycle.state === "terminal" && endedRoot.lifecycle.outcome === "cancelled");
    assert.ok(endedMember.lifecycle.state === "terminal" && endedMember.lifecycle.outcome === "cancelled");
    assert.ok(endedFiling.lifecycle.state === "terminal" && endedFiling.lifecycle.outcome === "cancelled");
    assert.equal(f.filing.imports(), 1);
    const parked = f.database.authority.writeIntents.get(original.writeIntentId);
    assert.ok(parked?.status === "parked");
    assert.equal(f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", source: "run-detail", type: "resolve-write-absent",
      requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), payload: { occurrenceKeyDigest: parked.idempotencyKeyDigest },
      target: { runId: cancelled.envelope.runId, expectedVersion: cancelled.version, writeIntentId: parked.writeIntentId,
        writeAttemptId: parked.currentAttemptId, intentGeneration: parked.generation, bindingProofDigest: parked.bindingProofDigest } }).state, "applied");
    assert.equal(f.filing.imports(), 1);
    assert.equal(ancestorEvidence([root, member]), before);
  });

  it.each([false, true])("stops the current filing at its own Import boundary (fenced: %s)", async fenced => {
    const { root, member, filing } = stoppedAncestors();
    const before = ancestorEvidence([root, member]);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const replacement = f.database.authority.runs.listChildren(member.envelope.runId).find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(replacement);
    const stop = () => assert.equal(f.canonical.kernel.execute({ ...command(replacement), type: "cancel" }).state, "applied");
    if (fenced) f.filing.next.page = { get lostClick() { stop(); return false; } };
    else f.filing.next.onOpen = stop;
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.deepEqual(stepped.outcome, { state: "abandoned", runId: replacement.envelope.runId, reason: "cancelled" });
    assert.equal(f.filing.imports(), Number(fenced));
    assert.equal(available(replacement), !fenced);
    assert.equal(f.canonical.kernel.execute(command(replacement)).state, fenced ? "rejected" : "applied");
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
    assert.equal(ancestorEvidence([root, member]), before);
  });
});

describe("historical filing without a reviewed address choice", () => {
  const historical = createEmergencyContactRetryWorld();
  let historicalTemplate: Awaited<ReturnType<typeof historical.prepareTemplate>>;
  afterEach(historical.cleanup);
  afterAll(() => historical.releaseSources());

  function emulateHistoricalAddressDefault() {
    const currentApprovedContact = contactRules.approvedEmergencyContact;
    return vi.spyOn(contactRules, "approvedEmergencyContact").mockImplementation(record => currentApprovedContact({
      ...record, contactAddress: { kind: "explicit",
        fields: { address1: null, address2: null, city: null, state: null, postalCode: null, country: "United States" } },
    }));
  }

  beforeAll(async () => {
    const currentReviewCommands = reviewInput.reviewCommands;
    const review = vi.spyOn(reviewInput, "reviewCommands").mockImplementation((...args) => {
      const commands = currentReviewCommands(...args);
      return { ...commands, command: (...commandArgs) => {
        const request = commands.command(...commandArgs);
        if (!("contactAddress" in request.payload)) return request;
        const { contactAddress: _choice, ...payload } = request.payload;
        return { ...request, payload };
      } };
    });
    const oldContact = emulateHistoricalAddressDefault();
    try {
      historicalTemplate = await historical.prepareTemplate(options);
    } finally {
      oldContact.mockRestore();
      review.mockRestore();
      await historical.cleanup();
    }
  });

  async function reopenHistoricalFiling() {
    f = await historical.reopenTemplate(historicalTemplate, options);
    const { root, member, filing } = stoppedAncestors();
    const { record, approval } = EmergencyContactMemberInputSchema.parse(member.input.parsed.value);
    assert.equal(record.contactAddress, undefined);
    const snapshot = f.database.authority.ocrReviews.snapshot(approval.snapshotId);
    assert.ok(snapshot);
    assert.deepEqual(snapshot.records.find(row => row.recordId === record.recordId), record);
    const saved = f.database.authority.writeIntents.listByRun(member.envelope.runId);
    assert.deepEqual(saved.map(intent => intent.status), ["committed"]);
    const runs = [root, member, filing];
    const descriptors = runs.map(run => {
      const descriptor = f.resolve(run.envelope.workflow);
      assert.ok(descriptor);
      return descriptor;
    });
    const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors });
    for (const run of runs) receipts.ensureReceipt(run.envelope.runId);
    return { member, filing, runs };
  }

  function assertNoFurtherWrites() {
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
    assert.equal(f.sessionOpens("ucpath"), 0);
    assert.equal(f.sessionOpens("onbase"), 0);
    assert.equal(f.filing.imports(), 0);
  }

  it("refuses immediate filing Retry while preserving the original receipts", async () => {
    const { member, filing, runs } = await reopenHistoricalFiling();
    const before = ancestorEvidence(runs);
    expect.soft(() => assert.equal(available(filing), false)).not.toThrow();
    expect.soft(() => {
      const result = f.canonical.kernel.execute(command(filing));
      assert.ok(result.state === "rejected");
      assert.equal(result.code, "RUN_CONTINUATION_REFUSED");
    }).not.toThrow();
    assert.deepEqual(f.database.authority.runs.listChildren(member.envelope.runId), [filing]);
    assert.equal(ancestorEvidence(runs), before);
    assertNoFurtherWrites();
  });

  it("refuses cold claim of an already-queued filing Retry while preserving the original receipts", async () => {
    const { member, filing, runs } = await reopenHistoricalFiling();
    const before = ancestorEvidence(runs);
    const oldContact = emulateHistoricalAddressDefault();
    try {
      assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    } finally {
      oldContact.mockRestore();
    }
    const successor = f.database.authority.runs.listChildren(member.envelope.runId)
      .find(run => run.envelope.retryOf === filing.envelope.runId);
    assert.ok(successor?.lifecycle.state === "queued");
    const snapshot = await f.snapshot();
    await historical.cleanup();
    f = await historical.reopenTemplate(snapshot, options);
    using logs = bindFixtureLogFiles(f.database, f.harness.authority.profile);
    const claimFailure = await f.raw.step(f.parentRun, signal()).then(() => undefined,
      (error: unknown) => error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error));
    expect.soft(claimFailure).toContain('"reason":"none-eligible"');
    expect.soft(logs.reader.searchStepNotes("Filing Retry refused: address-choice-unresolved", successor.envelope.runId)).toHaveLength(1);
    assert.deepEqual(f.current(successor.envelope.runId), successor);
    assert.equal(ancestorEvidence(runs), before);
    assertNoFurtherWrites();
  });
});

const accountingDefinition: typeof emergencyContactMemberWorkflow = {
  ...emergencyContactMemberWorkflow, version: 2,
  steps: emergencyContactMemberWorkflow.steps.map(([group, entries]) => [group, entries.map(entry => {
    if (entry.kind !== "delegate" || entry.id !== "onbase-filing" || !("policy" in entry)) return entry;
    return { ...entry, join: "all-settled", policy: { ...DelegationPolicySchema.parse(entry.policy), onChildFailed: "allow-partial" } };
  })]),
};
const accountingMember = compileWorkflow(accountingDefinition);

it("refuses to turn a stopped preview into a filing retry", async () => {
  const dry = { ...options, dryRun: true };
  const preview = await world.prepareTemplate(dry);
  await world.cleanup();
  f = await world.reopenTemplate(preview, dry);
  try {
    const { root, member, filing } = stoppedAncestors();
    assert.ok([root, member, filing].every(run => run.envelope.dryRun));
    assert.equal(filing.lifecycle.state === "terminal" && filing.lifecycle.outcome, "failed");
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(f.database.authority.runs.listChildren(member.envelope.runId).length, 1);
    assert.ok([...f.persistence.values()].every(value => value.submissions.length === 0));
    assert.equal(f.filing.imports(), 0);
  } finally {
    await world.cleanup();
  }
});

describe("all-settled filing edge", () => {
  const settledOptions = { ...options, memberDefinition: accountingMember };
  beforeAll(async () => {
    template = await world.prepareTemplate(settledOptions);
    await world.cleanup();
  });
  beforeEach(async () => { f = await world.reopenTemplate(template, settledOptions); });
  afterEach(world.cleanup);

  it("requires the whole batch to settle and preserves the finished settlements and receipts", async () => {
    const [member] = f.children();
    assert.ok(member?.lifecycle.state === "terminal" && member.lifecycle.outcome === "done");
    const [filing] = f.database.authority.runs.listChildren(member.envelope.runId);
    assert.ok(filing);
    assert.notEqual(f.current().lifecycle.state, "terminal");
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");

    const rootStep = await f.raw.step(f.parentRun, signal());
    assert.equal(rootStep.outcome.state, "done");
    const root = f.current();
    const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle,
      descriptors: [f.root.descriptor, accountingMember.descriptor] });
    const issued = [root, member].map(run => receipts.ensureReceipt(run.envelope.runId));
    const before = ancestorEvidence([root, member]);
    assert.doesNotThrow(() => authorizeFinishedEmergencyContactFilingRetry(f.database.authority, filing));
    assert.equal(available(filing), true);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.equal(stepped.run.envelope.retryOf, filing.envelope.runId);
    assert.equal(stepped.outcome.state, "done");
    assert.equal(available(stepped.run), false);
    assert.equal(f.canonical.kernel.execute(command(stepped.run)).state, "rejected");
    assert.equal(f.filing.imports(), 1);
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
    assert.deepEqual([root, member].map(run => receipts.ensureReceipt(run.envelope.runId)), issued);
    assert.equal(ancestorEvidence([root, member]), before);
  });

  it("answers Delete with the retained checkpoint refusal after the scoped filing settles", async () => {
    const [member] = f.children();
    assert.ok(member);
    const [filing] = f.database.authority.runs.listChildren(member.envelope.runId);
    assert.ok(filing);
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "done");
    const root = f.current();
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    const step = await f.raw.step(root, signal());
    assert.equal(step.run.envelope.retryOf, filing.envelope.runId);
    assert.equal(step.outcome.state, "done");
    const before = ancestorEvidence([root, member, filing, f.current(step.run.envelope.runId)]);
    const deleted = f.canonical.kernel.execute({ ...command(root), type: "delete" });
    assert.ok(deleted.state === "rejected");
    assert.equal(deleted.message, "This run owns a checkpoint still referenced by retained evidence.");
    assert.equal(ancestorEvidence([root, member, filing, f.current(step.run.envelope.runId)]), before);
  });
});

afterAll(() => world.releaseSources());
