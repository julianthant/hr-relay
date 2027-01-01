import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT } from '../../../../src/models/dashboard/assistant.js';
import assert from "node:assert/strict";
import { it } from "vitest";
import { BulkRunCommandRequestSchema, CommandRequestSchema, CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { OTHER, RUN, bulk, command, harness, id, landing } from "./command-executor.harness.js";

for (const code of ["OPERATOR_MUTATION_ORIGIN_REFUSED", "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED", "UNKNOWN_DENIAL"]) {
  for (const grouped of [false, true]) {
    it(`classifies ${code} for ${grouped ? "bulk" : "single"} without readback and retains the original denial`, async () => {
      const h = harness();
      h.setReply(() => Response.json({ state: "error", code, message: "private admission detail", retryable: false }, { status: 403 }));
      let reads = 0;
      const options = { ...h.options(), readback: async () => { reads++; return { state: "matched" as const, evidence: {} }; } };
      const outcome = await h.executor.execute(grouped ? bulk() : command(), options);
      assert.equal(outcome.kind, code === "UNKNOWN_DENIAL" ? "uncertain" : "refused");
      assert.equal(h.executor.retainedAttempts()[0].outcome?.cause, outcome.cause);
      assert.ok(outcome.cause instanceof Error && "code" in outcome.cause && outcome.cause.code === code);
      assert.equal(outcome.cause.message, "private admission detail"); assert.equal(reads, 0);
      assert.equal(outcome.kind === "refused" || outcome.kind === "uncertain", true);
      assert.doesNotMatch(outcome.feedback.text, /private admission detail/u);
      h.setReply(undefined);
      assert.equal((await h.executor.execute(command(70), h.options())).kind, code === "UNKNOWN_DENIAL" ? "refused" : "confirmed");
      if (grouped) assert.equal((await h.executor.execute(command(71, OTHER), h.options())).kind, code === "UNKNOWN_DENIAL" ? "refused" : "confirmed");
    });
  }
}

it("retains admitted worker pending without readback or a terminal result", async () => {
  const h = harness();
  const request = CommandRequestSchema.parse({ ...command(), family: "worker-browser", type: "stop-worker",
    target: { workerId: "person-lookup-worker-1", workflowId: "person-lookup", lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", expectedVersion: 1 } });
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  const options = h.options();
  const outcome = await h.executor.execute(request, { ...options, readback: async () => { assert.fail("pending cannot confirm from readback"); } });
  assert.equal(outcome.kind, "uncertain");
  assert.equal(h.executor.retainedAttempts()[0]?.request.commandId, request.commandId);
  assert.deepEqual(outcome.reply, { state: "pending", commandId: request.commandId });
});

it("treats unexpected pending Start as protocol uncertainty and retains the original attempt", async () => {
  const h = harness();
  const request = CommandRequestSchema.parse({ ...command(), family: "start", type: "start-run",
    target: { workflowId: "person-lookup", startPlanId: id(50), expectedVersion: 1 },
    payload: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "ab".repeat(32)])) });
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  const outcome = await h.executor.execute(request, h.options());
  assert.equal(outcome.kind, "uncertain");
  assert.equal(h.executor.retainedAttempts()[0]?.request.commandId, request.commandId);
});

it("checks an uncertain original without POST and releases only exact confirmed readback", async () => {
  const h = harness(); const request = command();
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  assert.equal((await h.executor.execute(request, h.options())).kind, "uncertain");
  const options = { ...h.options(), observe: async () => CommandResultSchema.parse({ state: "conflict", commandId: request.commandId, currentVersion: 3, message: "diagnostic" }) };
  assert.equal((await h.executor.check(request.commandId, options)).kind, "uncertain");
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  h.state.set(RUN, { version: 2, cancelled: true });
  assert.equal((await h.executor.check(request.commandId, { ...h.options(), observe: async () => CommandResultSchema.parse(landing(request)) })).kind, "confirmed");
  assert.equal(h.sent.length, 1);
  assert.equal((await h.executor.execute(command(12), h.options())).kind, "uncertain");
  assert.equal(h.sent.length, 2);
});

it("settles an exact recorded rejection as refused without POST and releases its lock; an errored rejection stays checkable", async () => {
  const h = harness(); const request = command();
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  assert.equal((await h.executor.execute(request, h.options())).kind, "uncertain");
  const rejected = (code: string) => ({ ...h.options(), observe: async () => CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code, message: "diagnostic" }) });
  assert.equal((await h.executor.check(request.commandId, rejected("bulk-child-errored"))).kind, "uncertain");
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  const outcome = await h.executor.check(request.commandId, rejected("invalid-state"));
  assert.equal(outcome.kind, "refused");
  assert.equal(outcome.kind === "refused" ? outcome.reason : "unexpected", undefined);
  assert.equal(h.executor.retainedAttempts().find(attempt => attempt.request.commandId === request.commandId)?.outcome?.kind, "refused");
  const again = await h.executor.check(request.commandId, rejected("invalid-state"));
  assert.equal(again.kind === "refused" ? again.reason : again.kind, "locked", "a settled refusal is not checked again");
  assert.equal(h.sent.length, 1, "checking reads the recorded outcome and never resends");
  assert.equal((await h.executor.execute(command(12), h.options())).kind, "uncertain");
  assert.equal(h.sent.length, 2, "the released lock admits the next command");
});

it("keeps mismatch checkable and rejects concurrent checks and A to B to A late publication", async () => {
  const h = harness(); const request = command();
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  await h.executor.execute(request, h.options());
  assert.equal((await h.executor.check(request.commandId, { ...h.options(), observe: async () => CommandResultSchema.parse(landing(request)) })).kind, "uncertain");
  let release!: (value: CommandResult) => void;
  const original = h.scope()!; const options = h.options(); const before = h.published.length;
  const pending = h.executor.check(request.commandId, { ...options, observe: () => new Promise(resolve => { release = resolve; }) });
  assert.equal((await h.executor.check(request.commandId, { ...options, observe: async () => CommandResultSchema.parse(landing(request)) })).kind, "refused");
  h.replaceScope({ ...original, dayRequest: {} }); h.replaceScope({ ...original, dayRequest: {} });
  h.state.set(RUN, { version: 2, cancelled: true }); release(CommandResultSchema.parse(landing(request)));
  assert.equal((await pending).kind, "uncertain");
  assert.equal(h.published.length, before + 1, "only synchronous overlap refusal published");
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  assert.equal((await h.executor.check(request.commandId, { ...h.options(), observe: async () => CommandResultSchema.parse(landing(request)) })).kind, "confirmed");
  assert.equal(h.sent.length, 1);
});

it.each(["actor", "client", "authority"])("cannot check/release original under changed %s", async field => {
  const h = harness(); const request = command(); h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  await h.executor.execute(request, h.options()); const prior = h.scope()!;
  h.replaceScope({ ...prior, ...(field === "actor" ? { actorId: "different" } : field === "client" ? { client: harness().client } : { authority: {} }) });
  let reads = 0;
  assert.equal((await h.executor.check(request.commandId, { ...h.options(), observe: async () => { reads++; return CommandResultSchema.parse(landing(request)); } })).kind, "refused");
  assert.equal(reads, 0); assert.equal(h.sent.length, 1);
});

it('retains the unknown preference lock for the same profile while allowing a different profile', async () => {
  const h = harness(), profileA = id(700), profileB = id(701);
  h.setReply(request => {
    assert.ok(!('targets' in request)); assert.equal(request.family, "assistant-model-preference");
    if (request.family !== "assistant-model-preference") assert.fail('preference-request-required');
    return { state: 'applied', commandId: request.commandId,
      affectedTargets: [{ family: "assistant-model-preference", profileId: request.target.profileId, revision: request.target.expectedRevision + 1 }] };
  });
  const options = h.options();
  const make = (n: number, profileId: string) => CommandRequestSchema.parse({ commandId: id(n), requestedAt: '2026-01-02T03:04:05.000Z',
    requestedBy: options.scope.actorId, source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
    target: { profileId, epoch: 2, expectedRevision: 0 }, payload: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } });
  const first = await h.executor.execute(make(901, profileA), { ...options, readback: async () => ({ state: "mismatch", evidence: null }) });
  assert.equal(first.kind, "uncertain"); assert.equal(h.sent.length, 1);
  const blocked = await h.executor.execute(make(902, profileA), options);
  assert.equal(blocked.kind, "refused"); assert.equal(h.sent.length, 1);
  const separate = await h.executor.execute(make(903, profileB), { ...options, readback: async () => ({ state: "mismatch", evidence: null }) });
  assert.equal(separate.kind, "uncertain"); assert.equal(h.sent.length, 2);
  assert.equal(h.executor.retainedAttempts().filter(attempt => attempt.outcome?.kind === "uncertain").length, 2);
});

for (const code of ["RUN_START_ITEM_RAN_AGAIN", "RUN_START_READINESS_BLOCKED", "RUN_START_READINESS_UNAVAILABLE", "RUN_START_READINESS_CHANGED", "PREFLIGHT_EVIDENCE_EXPIRED", "PREFLIGHT_TIMEOUT"]) {
  it(`uses catalog feedback for Start ${code} and retains private prose only as evidence`, async () => {
    const h = harness();
    const request = CommandRequestSchema.parse({ ...command(), family: "start", type: "start-run",
      target: { workflowId: "person-lookup", startPlanId: id(80), expectedVersion: 1 },
      payload: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "a".repeat(64)])) });
    const reply = { state: "rejected", commandId: request.commandId, code, message: "PRIVATE_KERNEL_MARKER" };
    h.setReply(() => reply);
    const outcome = await h.executor.execute(request, h.options());
    assert.equal(outcome.kind, "refused");
    assert.equal(outcome.feedback?.code, code);
    assert.equal(outcome.feedback?.text.includes("PRIVATE_KERNEL_MARKER"), false);
    assert.deepEqual(outcome.reply, reply);
  });
}

function settingsSave(n: number) {
  const patch = { "actor.label": { set: `label ${n}` } } as const;
  return CommandRequestSchema.parse({ commandId: id(n), requestedAt: "2026-08-03T12:00:00.000Z", requestedBy: "local-operator", source: "settings-surface",
    family: "settings", type: "apply-settings", target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
}

it.each([true, false])("frees the lock of an unknown Settings save once its read-back resolves it (landed: %s)", async landed => {
  const h = harness();
  h.setReply(() => { throw new Error("reply lost"); });
  assert.equal((await h.executor.execute(settingsSave(40), h.options())).kind, "uncertain");
  h.setReply(() => { throw new Error("reply lost"); });
  const blocked = await h.executor.execute(settingsSave(41), h.options());
  assert.equal(blocked.kind === "refused" && blocked.reason, "locked", "an unknown save holds the settings lock");
  assert.equal(h.sent.length, 1);
  const resolved = h.executor.resolve(id(40), landed, h.options().scope);
  assert.equal(resolved?.kind, landed ? "confirmed" : "refused");
  assert.equal(h.executor.resolve(id(40), !landed, h.options().scope), undefined, "a resolved attempt cannot be resolved again");
  await h.executor.execute(settingsSave(42), h.options());
  assert.equal(h.sent.length, 2, "the next save reaches Relay");
});

it("never resolves an unknown HR write from a surface read-back", async () => {
  const h = harness();
  h.setReply(() => { throw new Error("reply lost"); });
  assert.equal((await h.executor.execute(command(), h.options())).kind, "uncertain");
  assert.equal(h.executor.resolve(command().commandId, false, h.options().scope), undefined);
  const retained = h.executor.retainedAttempts()[0];
  assert.equal(retained.outcome?.kind, "uncertain", "the parked write keeps its unknown outcome for its decision card");
});

it("sends the versions frozen at confirmation after the served rows move on", async () => {
  const h = harness();
  const confirmed = bulk();
  h.state.set(RUN, { version: 9, cancelled: false });
  h.state.set(OTHER, { version: 4, cancelled: false });
  await h.executor.execute(confirmed, h.options());
  assert.equal(h.sent.length, 1);
  assert.deepEqual(BulkRunCommandRequestSchema.parse(JSON.parse(h.sent[0])).targets,
    [{ runId: RUN, expectedVersion: 1 }, { runId: OTHER, expectedVersion: 1 }]);
});

it("parks an unknown run or start outcome whatever a surface read-back reports", async () => {
  const start = CommandRequestSchema.parse({ ...command(50), family: "start", type: "start-run",
    target: { workflowId: "person-lookup", startPlanId: id(51), expectedVersion: 1 },
    payload: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "ab".repeat(32)])) });
  for (const request of [command(), start]) for (const landed of [true, false]) {
    const h = harness();
    h.setReply(() => { throw new Error("reply lost"); });
    await h.executor.execute(request, h.options());
    assert.equal(h.executor.resolve(request.commandId, landed, h.options().scope), undefined);
    assert.equal(h.executor.retainedAttempts()[0].outcome?.kind, "uncertain");
  }
});

it.each(["Sample dashboard is read-only.", "Dashboard environment is unavailable."])("blocks new and retained start commands under %s", async readOnlyReason => {
  const h = harness();
  const request = CommandRequestSchema.parse({ ...command(), family: "start", type: "start-run",
    target: { workflowId: "person-lookup", startPlanId: id(50), expectedVersion: 1 },
    payload: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "ab".repeat(32)])) });
  const options = h.options();
  h.setReply(() => ({ state: "pending", commandId: request.commandId }));
  assert.equal((await h.executor.execute(request, options)).kind, "uncertain");
  h.replaceScope({ ...options.scope, readOnlyReason });
  assert.equal((await h.executor.replay(request.commandId, h.options())).kind, "refused");
  assert.equal((await h.executor.execute({ ...request, commandId: id(51) }, h.options())).kind, "refused");
  assert.equal(h.sent.length, 1);
  assert.equal(h.executor.retainedAttempts().length, 1);
  h.replaceScope(options.scope);
  assert.equal((await h.executor.replay(request.commandId, options)).kind, "uncertain");
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0], h.sent[1]);
});
