import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { DelegationPolicySchema } from "../../../src/models/workflow/delegation-policy.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { emergencyContactMemberWorkflow } from "../../../src/workflows/emergency-contact-member/workflow.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";

const world = createEmergencyContactRetryWorld();
const options = { failures: 0, filingFailures: 1 };
type Fixture = Awaited<ReturnType<typeof world.reopenTemplate>>;
let template: Awaited<ReturnType<typeof world.prepareTemplate>>;
let f: Fixture;
const signal = () => new AbortController().signal;
const command = (run: RunRecord) => f.runCommand("retry", f.current(run.envelope.runId));
const available = (run: RunRecord) => aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle,
  f.current(run.envelope.runId), f.resolve);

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
    assert.equal(available(filing), true);
    const retry = command(filing);
    assert.equal(f.canonical.kernel.execute(retry).state, "applied");
    assert.equal(f.canonical.kernel.execute(retry).state, "already-applied");
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute({ ...command(root), type: "delete" }).state, "rejected");
    assert.equal(f.canonical.kernel.execute({ ...command(member), type: "delete" }).state, "rejected");

    const snapshot = await f.snapshot();
    await world.cleanup();
    f = await world.reopenTemplate(snapshot, options);
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.equal(stepped.run.envelope.retryOf, filing.envelope.runId);
    assert.equal(stepped.outcome.state, "done");
    assert.equal(f.filing.imports(), 1);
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
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(f.database.authority.runs.listChildren(member.envelope.runId).length, 1);
  });

  it("refuses a settled filing whose member no longer has its verified Save checkpoint", () => {
    const { member, filing } = stoppedAncestors();
    removeSaveCheckpoint(f.path, member);
    assert.equal(available(filing), false);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
    assert.equal(f.database.authority.runs.listChildren(member.envelope.runId).length, 1);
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
      assert.match(error.cause.message, /finished-emergency-contact-filing-save-unproved|delegation-approval-source-unavailable/u);
      return true;
    });
    assert.equal(f.current(successor.envelope.runId).lifecycle.state, "queued");
    assert.equal(f.filing.imports(), 0);
  });

  it("holds an UNKNOWN Import on the scoped attempt and refuses a second Retry or Stop", async () => {
    const { root, member, filing } = stoppedAncestors();
    const before = ancestorEvidence([root, member]);
    assert.equal(f.canonical.kernel.execute(command(filing)).state, "applied");
    f.filing.next.page.lostClick = true;
    const stepped = await f.raw.step(f.parentRun, signal());
    const current = f.current(stepped.run.envelope.runId);
    assert.equal(current.lifecycle.state, "parked-write");
    assert.equal(current.envelope.retryOf, filing.envelope.runId);
    assert.equal(available(current), false);
    assert.equal(f.canonical.kernel.execute(command(current)).state, "rejected");
    assert.equal(f.canonical.kernel.execute({ ...command(current), type: "cancel" }).state, "rejected");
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

// Model the next shipped member graph in this fixture; the workflow definitions belong to the accounting ticket.
const accountingDefinition: typeof emergencyContactMemberWorkflow = {
  ...emergencyContactMemberWorkflow, version: 2,
  steps: emergencyContactMemberWorkflow.steps.map(([group, entries]) => [group, entries.map(entry => {
    if (entry.kind !== "delegate" || entry.id !== "onbase-filing" || !("policy" in entry)) return entry;
    return { ...entry, join: "all-settled", policy: { ...DelegationPolicySchema.parse(entry.policy), onChildFailed: "allow-partial" } };
  })]),
};
const accountingMember = compileWorkflow(accountingDefinition);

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
});

afterAll(() => world.releaseSources());
