import assert from "node:assert/strict";
import { it } from "vitest";
import { type CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { deriveBulkChildCommandId } from "../../../../src/rules/commands/command-groups.js";
import { OTHER, RUN, bulk, command, deferred, harness, id, landing, vector } from "./command-executor.harness.js";

it("requires matching authoritative readback and retains the immutable parsed envelope", async () => {
  const h = harness();
  const input = { ...command(), reason: "Operator review" };
  const outcome = await h.executor.execute(input, h.options());
  assert.equal(outcome.kind, "confirmed");
  const retained = h.executor.retainedAttempts()[0];
  assert.equal(retained.body, h.sent[0]);
  assert.equal(Object.isFrozen(retained.request), true);
  assert.ok("target" in retained.request);
  assert.equal(Object.isFrozen(retained.request.target), true);
  input.reason = "changed";
  assert.notEqual(retained.request.reason, input.reason);
  assert.equal(h.published.length, 1);
});

it("refuses missing readback before dispatch rather than defaulting to success", async () => {
  const h = harness();
  const options = h.options();
  Reflect.deleteProperty(options, "readback");
  assert.equal((await h.executor.execute(command(), options)).kind, "failed");
  assert.equal(h.sent.length, 0);
});

it.each(["wrong-id", "wrong-target", "malformed"])("retains %s post-dispatch reply as uncertain and blocks fresh bypass", async problem => {
  const h = harness();
  h.setReply(request => {
    assert.ok(!("targets" in request));
    const result = landing(request);
    return problem === "wrong-id" ? { ...result, commandId: id(999) }
      : problem === "wrong-target" ? { ...result, affectedTargets: [{ family: "run", runId: OTHER }] } : {};
  });
  const result = await h.executor.execute(command(), h.options());
  assert.equal(result.kind, "uncertain");
  assert.equal(h.executor.retainedAttempts()[0].outcome, result);
  assert.equal((await h.executor.execute(command(11, RUN, 99), h.options())).kind, "refused");
  assert.equal(h.sent.length, 1);
});

it.each(["mismatch", "throw", "descendant-outside-admission"])("keeps %s readback uncertain with original diagnostics", async problem => {
  const h = harness();
  const cause = new Error("private readback failure");
  h.setReply(request => {
    assert.ok(!("targets" in request));
    const result = landing(request);
    return problem === "descendant-outside-admission" ? { ...result, affectedTargets: [...result.affectedTargets, { family: "run", runId: OTHER }] } : result;
  });
  const defaults = h.options();
  const options = { ...defaults, readback: problem === "throw" ? async () => { throw cause; } : defaults.readback };
  const result = await h.executor.execute(command(), options);
  assert.equal(result.kind, "uncertain");
  if (problem === "throw") assert.equal(result.cause, cause);
  if (result.kind !== "uncertain") assert.fail("expected uncertain");
  assert.doesNotMatch(result.feedback.text, /private/);
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
});

it.each(["pending", "bulk-child-errored"])("treats a %s reply as uncertain and replays only the retained bytes", async reply => {
  const h = harness();
  h.setReply(request => reply === "pending" ? { state: "pending", commandId: request.commandId }
    : { state: "rejected", commandId: request.commandId, code: reply, message: "private kernel prose" });
  assert.equal((await h.executor.execute(command(), h.options())).kind, "uncertain");
  assert.equal(h.sent.length, 1);
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  h.setReply(undefined);
  const replayed = await h.executor.replay(id(10), h.options());
  assert.equal(replayed.kind, "confirmed");
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0], h.sent[1]);
  assert.equal((await h.executor.execute(command(11, RUN, 2), h.options())).kind, "confirmed");
});

it.each(["policy-refused", "conflict", "confirmation-required"])("settles %s without inventing readback or displaying server prose", async state => {
  const h = harness();
  h.setReply(request => state === "policy-refused" ? { state: "rejected", commandId: request.commandId, code: "policy-refused", message: "private" }
    : state === "conflict" ? { state, commandId: request.commandId, currentVersion: 4, message: "private" }
    : { state, commandId: request.commandId, warningDigest: "d".repeat(64), message: "private" });
  const result = await h.executor.execute(command(), { ...h.options(), readback: async () => assert.fail("must not read a refused command") });
  assert.equal(result.kind, state === "policy-refused" ? "refused" : state);
  assert.ok(result.kind !== "confirmed"); assert.doesNotMatch(result.feedback.text, /private/);
  if (result.kind === "confirmation-required") assert.equal(result.warningDigest, "d".repeat(64));
});

it("retains an authoritative superseded Settings readback as conflict", async () => {
  const h = harness();
  const result = await h.executor.execute(command(), { ...h.options(), readback: async () => ({ state: "conflict", evidence: { revision: 3 } }) });
  assert.equal(result.kind, "conflict");
});

it("shares pending target/action locks across single, bulk and replay regardless of version", async () => {
  const h = harness(); const pending = deferred<unknown>();
  h.setReply(() => pending.promise);
  const one = h.executor.execute(command(), h.options());
  assert.equal((await h.executor.execute(bulk(), h.options())).kind, "refused");
  assert.equal((await h.executor.replay(id(10), h.options())).kind, "refused");
  assert.equal((await h.executor.execute(command(11, RUN, 2), h.options())).kind, "refused");
  pending.resolve({ state: "rejected", commandId: id(10), code: "policy-refused", message: "refused" });
  await one;
  h.setReply(undefined);
  const many = await h.executor.execute(bulk(), h.options());
  assert.equal(many.kind, "confirmed");
  assert.deepEqual(many.children?.map(child => child.kind), ["confirmed", "confirmed"]);
});

it("preflights every bulk lock without partially reserving or sending other targets", async () => {
  const h = harness(); h.setReply(() => { throw new Error("connection lost"); });
  await h.executor.execute(command(), h.options());
  assert.equal((await h.executor.execute(bulk(), h.options())).kind, "refused");
  h.setReply(undefined);
  assert.equal((await h.executor.execute(command(11, OTHER), h.options())).kind, "confirmed");
  assert.equal(h.sent.length, 2);
});

it.each(["id", "type", "count", "order", "child-id", "duplicate", "short-vector"])("retains malformed bulk %s as uncertain", async field => {
  const h = harness();
  h.setReply(request => {
    assert.ok("targets" in request);
    const result = vector(request);
    if (field === "id") return { ...result, bulkCommandId: id(99) };
    if (field === "type") return { ...result, type: "bump" };
    if (field === "count") return { ...result, requestedCount: 3 };
    if (field === "order") return { ...result, results: [...result.results].reverse() };
    if (field === "child-id") return { ...result, results: [{ ...result.results[0], commandId: id(99) }, result.results[1]] };
    if (field === "duplicate") return { ...result, results: [result.results[0], result.results[0]] };
    return { ...result, results: [result.results[0]] };
  });
  assert.equal((await h.executor.execute(bulk(), h.options())).kind, "uncertain");
  assert.equal((await h.executor.execute(command(11, OTHER), h.options())).kind, "refused");
});

it("preserves mixed child outcomes, keeps only uncertain locks, and replays the full ordered envelope", async () => {
  const h = harness();
  const request = bulk(20, [RUN, OTHER, id(3), id(4)]);
  h.setReply(input => {
    assert.ok("targets" in input);
    const result = vector(input);
    h.state.set(RUN, { version: 2, cancelled: true });
    return { ...result, results: [result.results[0], { ...result.results[1], outcome: "conflict", replayed: undefined, currentVersion: 3 },
      { outcome: "refused", runId: id(3), commandId: result.results[2].commandId, code: "policy-refused", detail: "private" },
      { outcome: "errored", runId: id(4), commandId: result.results[3].commandId, detail: "private" }] };
  });
  const result = await h.executor.execute(request, h.options());
  assert.equal(result.kind, "uncertain");
  assert.deepEqual(result.children?.map(child => child.kind), ["confirmed", "conflict", "refused", "uncertain"]);
  h.setReply(undefined);
  assert.equal((await h.executor.execute(command(11, id(4)), h.options())).kind, "refused");
  assert.equal((await h.executor.replay(request.commandId, h.options())).kind, "confirmed");
  assert.equal(h.sent[0], h.sent[1]);
});

it("accepts the kernel's errored prefix and retains unattempted targets in order", async () => {
  const h = harness();
  h.setReply(request => {
    assert.ok("targets" in request);
    return { ...vector(request), results: [{ outcome: "errored", runId: RUN, commandId: deriveBulkChildCommandId(request.bulkCommandId, RUN), detail: "private" }] };
  });
  const result = await h.executor.execute(bulk(), h.options());
  assert.deepEqual(result.children?.map(child => child.kind), ["uncertain", "refused"]);
  assert.equal(result.children?.[1].kind === "refused" && result.children[1].reason, "not-attempted");
  h.setReply(undefined);
  assert.equal((await h.executor.execute(command(11, OTHER), h.options())).kind, "confirmed");
  assert.equal((await h.executor.execute(command(12), h.options())).kind, "refused");
});

for (const replacement of ["day-ABA", "actor", "client", "authority", "unmounted"] as const) {
  it(`suppresses old ${replacement} publication and retains uncertainty outside consumer lifetime`, async () => {
    const h = harness(); const pending = deferred<unknown>();
    h.setReply(() => pending.promise);
    const original = h.options();
    const running = h.executor.execute(command(), original);
    assert.ok(original.scope);
    h.replaceScope(replacement === "unmounted" ? undefined : { ...original.scope,
      ...(replacement === "actor" ? { actorId: "another-operator" } : replacement === "client" ? { client: harness().client }
        : replacement === "authority" ? { authority: {} } : { dayRequest: {} }) });
    pending.reject(new Error("unknown transport effect"));
    assert.equal((await running).kind, "uncertain");
    assert.equal(h.published.length, 0);
    assert.equal(h.executor.retainedAttempts().length, 1);
    if (replacement === "unmounted") h.replaceScope({ ...original.scope, authority: {} });
    const nextOptions = h.options();
    const refused = await h.executor.execute({ ...command(11), requestedBy: nextOptions.scope.actorId }, nextOptions);
    assert.equal(refused.kind, "refused");
    assert.ok(refused.kind === "refused" && refused.reason === "locked");
    if (replacement === "actor") assert.equal((await h.executor.replay(id(10), h.options())).kind, "refused");
  });
}

it("replays through a replacement client only on explicit same-actor request", async () => {
  const h = harness(); h.setReply(() => { throw new Error("unknown"); });
  await h.executor.execute(command(), h.options());
  const next = harness(); const original = h.options().scope;
  h.replaceScope({ ...original, client: next.client, authority: {}, dayRequest: {} });
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  const result = await h.executor.replay(id(10), { ...h.options(), readback: next.options().readback });
  assert.equal(result.kind, "confirmed");
  assert.equal(next.sent[0], h.sent[0]);
});

it("an older completed attempt cannot clear a newer pending reservation even when publication throws", async () => {
  const h = harness(); const next = deferred<unknown>(); let newer: Promise<CommandOutcome> | undefined;
  const cause = new Error("subscriber failed");
  const result = await h.executor.execute(command(), { ...h.options(), publish: () => {
    h.setReply(() => next.promise);
    newer = h.executor.execute(command(11, RUN, 2), h.options());
    throw cause;
  } });
  assert.equal(result.kind, "confirmed"); assert.equal(result.cause, cause);
  assert.equal((await h.executor.execute(command(12, RUN, 3), h.options())).kind, "refused");
  assert.equal(h.sent.length, 2);
  next.resolve({ state: "rejected", commandId: id(11), code: "policy-refused", message: "private" });
  assert.equal((await newer)?.kind, "refused");
});


it("suppresses a confirmed old result after an A to B to A request transition", async () => {
  const h = harness(); const read = deferred<unknown>();
  const options = h.options();
  const running = h.executor.execute(command(), { ...options, readback: async (request, reply, scope) => {
    await read.promise;
    return options.readback(request, reply, scope);
  } });
  await new Promise(resolve => setTimeout(resolve, 0));
  h.replaceScope({ ...options.scope, dayRequest: {} });
  h.replaceScope({ ...options.scope, dayRequest: {} });
  read.resolve(undefined);
  assert.equal((await running).kind, "confirmed");
  assert.equal(h.published.length, 0);
});

it("refuses invalid composition, replaced scope, changed actor and reused identity before sending", async () => {
  const h = harness(); const options = h.options();
  assert.equal((await h.executor.execute({}, options)).kind, "failed");
  assert.equal((await h.executor.execute({ ...command(), requestedBy: "another-operator" }, options)).kind, "refused");
  h.replaceScope({ ...options.scope, authority: {} });
  assert.equal((await h.executor.execute(command(), options)).kind, "refused");
  assert.equal(h.sent.length, 0);
  h.replaceScope(options.scope);
  await h.executor.execute(command(), options);
  assert.equal((await h.executor.execute(command(), options)).kind, "refused");
  assert.equal(h.sent.length, 1);
});

it("a pending bulk blocks single children and reserves the child command identities", async () => {
  const h = harness(); const pending = deferred<unknown>();
  h.setReply(() => pending.promise);
  const request = bulk(); const running = h.executor.execute(request, h.options());
  assert.equal((await h.executor.execute(command(11, OTHER, 99), h.options())).kind, "refused");
  pending.resolve({ state: "refused", code: "policy-refused", message: "private" });
  await running;
  assert.equal((await h.executor.execute({ ...command(), commandId: deriveBulkChildCommandId(request.bulkCommandId, RUN) }, h.options())).kind, "refused");
  assert.equal(h.sent.length, 1);
});


it("retains failure resolution payload bytes through mutation and explicit replay", async () => {
  const h = harness();
  h.setReply(request => ({ state: "pending", commandId: request.commandId }));
  const input = { ...command(), family: "failure-resolution", type: "annotate-failure", target: { runId: RUN, failureId: id(90), expectedVersion: 1 },
    payload: { action: "resolve" } };
  assert.equal((await h.executor.execute(input, h.options())).kind, "uncertain");
  const parsed = CommandRequestSchema.parse(JSON.parse(h.sent[0]));
  assert.equal(parsed.family, "failure-resolution");
  if (parsed.family !== "failure-resolution") assert.fail("expected failure-resolution");
  assert.equal(parsed.payload.action, "resolve");
  input.payload.action = "reopen";
  await h.executor.replay(input.commandId, h.options());
  assert.equal(h.sent[0], h.sent[1]);
  assert.equal(h.executor.retainedAttempts().length, 1);
});


it("publishes current refusal feedback through the same owner while replaced scopes stay silent", async () => {
  const h = harness(); const original = h.options();
  const pending = deferred<unknown>(); h.setReply(() => pending.promise);
  const running = h.executor.execute(command(), original);
  const result = await h.executor.execute(command(11), original);
  assert.equal(result.kind, "refused"); assert.equal(h.published.length, 1);
  assert.equal(h.published[0], result);
  h.replaceScope({ ...original.scope, authority: {} });
  await h.executor.execute(command(12), original);
  assert.equal(h.published.length, 1);
  pending.resolve({ state: "rejected", commandId: id(10), code: "policy-refused", message: "private" });
  await running;
  assert.equal(h.published.length, 1);
});


it.each(["Sample dashboard is read-only.", "Dashboard environment is unavailable."])("refuses new and retained commands before dispatch under %s", async readOnlyReason => {
  const h = harness();
  const options = h.options();
  h.setReply(request => ({ state: "pending", commandId: request.commandId }));
  assert.equal((await h.executor.execute(command(), options)).kind, "uncertain");
  const denied = { ...options.scope, readOnlyReason };
  h.replaceScope(denied);
  assert.equal((await h.executor.replay(id(10), options)).kind, "refused");
  assert.equal((await h.executor.execute(command(11, OTHER), options)).kind, "refused");
  assert.equal(h.sent.length, 1);
  assert.equal(h.executor.retainedAttempts().length, 1);
  h.replaceScope(options.scope);
  h.setReply(undefined);
  assert.equal((await h.executor.replay(id(10), options)).kind, "confirmed");
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0], h.sent[1]);
});
