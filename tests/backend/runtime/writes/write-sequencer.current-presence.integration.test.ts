import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { contactEffectIdentity, UcpathContactEffectProofSchema, type UcpathContactEffectProof } from "../../../../src/models/systems/ucpath/emergency-contacts.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { TransactionOutcomeSchema } from "../../../../src/rules/write-safety/write-safety.js";
import fixture from "../../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { ambiguousProbeVerdict, unknownProbeVerdict, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { contactSaveMember, createEmergencyContactSaveWorld } from "../../../support/helpers/backend/emergency-contact-save-world.js";

const world = createEmergencyContactSaveWorld();
afterEach(world.cleanup);

async function observedContact() {
  let respond: ((verdict: unknown) => unknown) | undefined;
  let captured: (() => void) | undefined;
  let reads = 0;
  const seed = await world.memberFixture({ sourcePage: null });
  const f = await world.memberFixture({ sourcePage: null, rows: seed.persistence.snapshot().rows, contactRead(verdict) {
    if (respond === undefined) return verdict;
    reads += 1;
    return respond(verdict);
  }, contactCaptured() {
    if (reads === 1) captured?.();
  } });
  const [saved] = seed.database.authority.writeIntents.listByRun(seed.run.envelope.runId);
  assert.ok(saved?.status === "committed");
  const intent = f.database.authority.writeIntents.findByPermanentKey(saved.system, saved.idempotencyKey);
  assert.ok(intent?.status === "observed-present");
  const proof = UcpathContactEffectProofSchema.parse(intent.observedProof.value);

  async function reuse(reply: (verdict: unknown) => unknown, options: { sourcePage: number | null; signal?: AbortSignal; captured?: () => void }) {
    respond = reply;
    captured = options.captured;
    const fresh = f.execution.start(contactSaveMember.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, options.sourcePage), { dryRun: false });
    const result = await f.execution.execute(fresh, options.signal ?? world.SIGNAL);
    const { authority } = f.database;
    const { runId, workflow, itemId } = fresh.envelope;
    assert.equal(reads, 1);
    assert.ok(intent);
    assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), intent);
    assert.equal(authority.writeIntents.countDryRunEvidenceByRun(runId).writeAttempts, 0);
    assert.equal(f.persistence.submissions.length, 0);
    return { result, failures: authority.failures.listByRun(runId), facts: authority.runStateFacts.list(runId).map(row => row.fact),
      checkpoint: authority.runCheckpoints.latest(workflow, itemId, "contact-preview"), children: authority.runs.listChildren(runId) };
  }
  return { f, intent, proof, reuse };
}

function assertNothingFollowed(f: Awaited<ReturnType<typeof observedContact>>["f"],
  { checkpoint, children }: Awaited<ReturnType<Awaited<ReturnType<typeof observedContact>>["reuse"]>>) {
  assert.equal(checkpoint, undefined);
  assert.deepEqual(children, []);
  assert.equal(f.filing.imports(), 0);
}

function differentEmployee(proof: UcpathContactEffectProof) {
  return { state: "present", proof: { ...proof, emplId: "10000002", contacts: { ...proof.contacts, emplId: "10000002" } } };
}

function differentContact(proof: UcpathContactEffectProof) {
  const effect = { ...proof.effect, phone: "2025550101" };
  assert.notEqual(proof.effect.phone, effect.phone);
  const rows = proof.contacts.rows.map(row => row.kind === "contact" && contactEffectIdentity(row.effect) === contactEffectIdentity(proof.effect)
    ? { ...row, effect } : row);
  return { state: "present", proof: { ...proof, effect, contacts: { ...proof.contacts, rows } } };
}

it("reuses an observed contact after one registered read agrees and keeps the original proof", async () => {
  const { intent, reuse } = await observedContact();
  const { result, failures, checkpoint } = await reuse(verdict => verdict, { sourcePage: null });
  assert.deepEqual(failures, []);
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  const outcome = TransactionOutcomeSchema.parse(checkpoint?.output.value);
  assert.equal(outcome.disposition, "already-present");
  assert.equal(outcome.proofSource, "durable-intent");
  assert.deepEqual(outcome.proof, intent.observedProof);
});

it("refuses an observed contact when one registered read finds it absent", async () => {
  const { f, reuse } = await observedContact();
  f.persistence.replacePersisted(UcpathContactPageSnapshotSchema.parse(fixture.page));
  const refused = await reuse(verdict => {
    assert.partialDeepStrictEqual(verdict, { state: "absent" });
    return verdict;
  }, { sourcePage: 1 });
  assert.deepEqual(refused.failures.map(failure => failure.code), ["WRITE_COMMITTED_EFFECT_ABSENT"]);
  assertNothingFollowed(f, refused);
});

it.each([
  { conflict: "a different employee", conflicting: differentEmployee },
  { conflict: "a different contact for the same employee", conflicting: differentContact },
])("refuses a present read of $conflict and keeps the observed proof", async ({ conflicting }) => {
  const { f, proof, reuse } = await observedContact();
  const refused = await reuse(() => conflicting(proof), { sourcePage: 1 });
  assert.deepEqual(refused.failures.map(failure => failure.code), ["SAVED_EFFECT_MISMATCH"]);
  assertNothingFollowed(f, refused);
});

it.each([
  { state: "ambiguous", reply: () => ambiguousProbeVerdict(WRITE_FIXTURE_NOW), reason: "prewrite-probe-ambiguous", summary: /found 2 matches; refusing to fence or click/u },
  { state: "unknown", reply: () => unknownProbeVerdict(WRITE_FIXTURE_NOW), reason: "prewrite-probe-unknown", summary: /is indeterminate; refusing to fence or click/u },
  { state: "unreadable", reply: () => { throw new Error("synthetic read interrupted"); }, reason: "prewrite-probe-exception", summary: /target state is unknown/u },
])("refuses an $state current read without another attempt", async ({ reply, reason, summary }) => {
  const { f, reuse } = await observedContact();
  const refused = await reuse(reply, { sourcePage: 1 });
  assert.ok(refused.result.run?.lifecycle.state === "terminal" && refused.result.run.lifecycle.outcome === "failed");
  assert.equal(refused.failures.length, 1);
  assert.match(refused.failures[0]?.summary ?? "", summary);
  assert.equal(refused.failures[0]?.writeAuthorityReason?.code, reason);
  assertNothingFollowed(f, refused);
});

it.each(["during", "after"] as const)("does not accept a positive current read when the run is cancelled %s the read", async moment => {
  const { f, reuse } = await observedContact();
  const stop = new AbortController();
  const cancel = () => stop.abort(new Error("operator cancelled"));
  const refused = await reuse(verdict => {
    assert.partialDeepStrictEqual(verdict, { state: "present" });
    if (moment === "during") cancel();
    return verdict;
  }, { sourcePage: 1, signal: stop.signal, ...(moment === "after" ? { captured: cancel } : {}) });
  assert.equal(stop.signal.aborted, true);
  assert.deepEqual(refused.result.outcomes.map(outcome => outcome.state), ["abandoned"]);
  const probe = refused.facts.find(fact => fact.kind === "step-started" && fact.name === "reuse-probe");
  assert.ok(probe?.kind === "step-started");
  assert.deepEqual(refused.facts.flatMap(fact => fact.kind === "step-finished" && fact.execution === probe.execution ? [fact.outcome] : []), ["cancelled"]);
  assertNothingFollowed(f, refused);
});
