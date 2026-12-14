import assert from "node:assert/strict";
import { it } from "vitest";
import type { CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { attemptTransition, attemptUnresolved, commandAttemptView, outcomeEffect, uncertainOutcome } from "../../../../src/dashboard/app/commands/command-outcome.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../src/models/failures/error-catalog.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { command, deferred, harness, id, landing } from "./command-executor.harness.js";

const refusal = formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {}));

function loseReply(): never {
  throw new Error("reply lost");
}

it("shows call-refused only when the call changed nothing, with or without a request", async () => {
  const locked = harness();
  locked.setReply(loseReply);
  await locked.executor.execute(command(), locked.options());
  const blocked = await locked.executor.execute(command(11), locked.options());
  assert.deepEqual(commandAttemptView(blocked), { view: "call-refused", feedback: refusal, reason: "locked" });
  assert.equal(outcomeEffect(blocked), "none");
  assert.equal(locked.sent.length, 1);

  const denied = harness();
  denied.setReply(() => Response.json({ state: "error", code: "OPERATOR_MUTATION_ORIGIN_REFUSED", message: "denied", retryable: false }, { status: 403 }));
  const turnedAway = await denied.executor.execute(command(), denied.options());
  assert.deepEqual(commandAttemptView(turnedAway), { view: "call-refused", feedback: refusal, reason: "before-effect" });
  assert.equal(outcomeEffect(turnedAway), "none");
  assert.equal(denied.state.size, 0);
});

it("reads the effect from the reply and children when the outcome kind says otherwise", () => {
  const { commandId } = command();
  const applied = CommandResultSchema.parse(landing(command()));
  const pending = CommandResultSchema.parse({ state: "pending", commandId });
  const refusedOver = (reply: typeof applied): CommandOutcome => ({ kind: "refused", commandId, reply, feedback: refusal });
  assert.equal(outcomeEffect(refusedOver(applied)), "landed");
  assert.equal(outcomeEffect(refusedOver(pending)), "unknown");
  assert.equal(outcomeEffect({ kind: "refused", commandId, feedback: refusal, children: [refusedOver(applied)] }), "landed");
  assert.equal(outcomeEffect({ kind: "refused", commandId, feedback: refusal, children: [refusedOver(applied), refusedOver(pending)] }), "unknown");
});

it("blocks a replacement while an attempt is pending or unknown and admits one after it settles", async () => {
  const h = harness();
  const reply = deferred<unknown>();
  h.setReply(() => reply.promise);
  const first = h.executor.execute(command(), h.options());
  assert.equal(attemptUnresolved(h.executor.retainedAttempts()[0]), true);
  assert.equal((await h.executor.execute(command(11), h.options())).kind, "refused");
  reply.resolve({ state: "rejected", commandId: id(10), code: "policy-refused", message: "refused" });
  await first;
  assert.equal(attemptUnresolved(h.executor.retainedAttempts()[0]), false);

  h.setReply(loseReply);
  assert.equal((await h.executor.execute(command(12), h.options())).kind, "uncertain");
  assert.equal(attemptUnresolved(h.executor.retainedAttempts()[1]), true);
  assert.equal((await h.executor.execute(command(13), h.options())).kind, "refused");
  assert.equal(h.sent.length, 2);
});

it("leaves a draft unregistered when a dispatch guard refuses it", async () => {
  assert.deepEqual(attemptTransition("absent", { type: "create" }), { phase: "absent", release: "none" });
  const h = harness();
  h.setReply(loseReply);
  await h.executor.execute(command(), h.options());
  await h.executor.execute(command(11), h.options());
  assert.deepEqual(h.executor.retainedAttempts().map(attempt => attempt.request.commandId), [id(10)]);
});

it("lets a surface read-back settle only an unknown outcome, whether or not the command landed", () => {
  const { commandId } = command();
  const unknown = commandAttemptView(uncertainOutcome(commandId, "reply lost"));
  const landed: CommandOutcome = { kind: "confirmed", commandId, readback: undefined };
  const absent: CommandOutcome = { kind: "refused", commandId, feedback: refusal };
  for (const outcome of [landed, absent]) {
    assert.deepEqual(attemptTransition("settled", { type: "resolve", retained: unknown, outcome }), { phase: "settled", outcome, release: "all" });
    assert.deepEqual(attemptTransition("settled", { type: "resolve", retained: commandAttemptView(landed), outcome }), { refused: "locked" });
    assert.deepEqual(attemptTransition("pending", { type: "resolve", retained: unknown, outcome }), { refused: "locked" });
    assert.deepEqual(attemptTransition("absent", { type: "resolve", retained: unknown, outcome }), { refused: "attempt-unavailable" });
  }
});
