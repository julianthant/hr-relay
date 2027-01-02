import { historyEditToken } from "../../support/helpers/assistant-m1-history-fixture.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { z } from "zod";
import { Hono } from "hono";
import type { DashboardApp } from "../../../src/backend/transports/http/routes/api-types.js";
import { registerAssistantRoutes } from "../../../src/backend/transports/http/routes/assistant.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { ChatGptResourceClosureUnprovedError } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { assistantPersonBinding, resolveAssistantReply } from "../../../src/backend/assistant/replies.js";
import { AssistantChangeOutput } from "../../../src/backend/assistant/plugins/plugin.js";
import { AssistantWorkflowFactSchema, assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { AssistantM1MessagePayloadSchema, AssistantM1RespondEnvelopeSchema, AssistantReplyPartsSchema, AssistantReplySchema } from "../../../src/models/dashboard/assistant.js";
import { partialTextStream } from "../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID } from "../../support/helpers/phase1f-executor-harness.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { ASSISTANT_PROVIDER_EFFORTS } from "../../../src/models/config/assistant-model-preference.js";
import { answered, call, message, result, world, type AssistantM1Sessions } from "./assistant-service-world.js";

function routingFacts() {
  const lookup = DESCRIPTORS.find(descriptor => descriptor.id === "person-lookup") ?? assert.fail();
  const check = DESCRIPTORS.find(descriptor => descriptor.id === "ucpath-check");
  if (check !== undefined) return assistantWorkflowFacts([lookup, check]);
  const facts = [...assistantWorkflowFacts([lookup]).facts, AssistantWorkflowFactSchema.parse({
    id: "ucpath-check", label: "Check in UCPath", summary: "Read the current job status and termination date.", category: "search",
    input: { placeholder: "Enter one employee ID", entries: "The whole text is one entry", fields: ["emplId"], examples: [] },
    start: "live-read", steps: [{ label: "Read current job row", description: null }], omittableSteps: [], rerun: "unavailable",
  })];
  const bytes = canonicalJsonStringify({ format: 1, workflows: facts });
  return { facts, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}
const sessionCall = (workflow: string) => call("start_session", { workflow, entries: ["[[E1.g1]]"] });

it.each([
  [`Run Check in UCPath for ${EXECUTOR_EID}`, "ucpath-check", "Check in UCPath"],
  [`Check UCPath for ${EXECUTOR_EID}`, "ucpath-check", "ucpath-check"],
  [`Can you check in UCPath for ${EXECUTOR_EID}?`, "ucpath-check", "ucpath-check"],
  [`Use ucpath-check for ${EXECUTOR_EID}`, "ucpath-check", "ucpath-check"],
  [`Look up ${EXECUTOR_EID}`, "person-lookup", "person-lookup"],
  [`Run Person Lookup for ${EXECUTOR_EID}`, "person-lookup", "Person Lookup"],
])("routes %s through the selected workflow", async (request, expected, toolWorkflow) => {
  const w = await world(routingFacts()); try {
    const starts: Parameters<AssistantM1Sessions["start"]>[1][] = [];
    w.offerSessions({ async start(_turn, input) { starts.push(input); return [w.run()]; } });
    w.script.push(sessionCall(expected === "ucpath-check" ? "person-lookup" : "ucpath-check"), body => {
      const output = body.input.at(-1); assert.ok(output && "type" in output && output.type === "function_call_output");
      assert.match(output.output, new RegExp(expected, "u"));
      return sessionCall(toolWorkflow);
    }, message("Started."));
    assert.ok(answered(await w.send(w.request(undefined, request))).parts.some(part => part.kind === "session"));
    assert.deepEqual(starts, [{ workflowId: expected, entries: [String(EXECUTOR_EID)] }]);
  } finally { await w.close(); }
});

it.each([
  [`Check the employment status of ${EXECUTOR_EID}`, "start_session"],
  [`Run Check in UCPath or Person Lookup for ${EXECUTOR_EID}`, "propose_workflow_start"],
  [`Look up ${EXECUTOR_EID} or check UCPath`, "start_session"],
  [`Check UCPath and look up ${EXECUTOR_EID}`, "start_session"],
])("asks which workflow to use for %s before taking action", async (request, tool) => {
  const w = await world(routingFacts()); try {
    let starts = 0;
    w.offerSessions({ async start() { starts++; return [w.run()]; } });
    const chat = w.create();
    w.script.push(tool === "start_session" ? sessionCall("person-lookup")
      : call(tool, { workflow: "person-lookup", entries: ["[[E1.g1]]"], dryRun: false }));
    assert.deepEqual(answered(await w.send(w.request(chat, request))).parts, [
      { kind: "text", runs: [{ kind: "plain", text: "Should I use Check in UCPath or Person Lookup?" }] },
    ]);
    assert.equal(starts, 0);
    assert.equal(w.typed().owner.open(chat), undefined);
  } finally { await w.close(); }
});

it.each(["Check the queue", "Check the status of the run"])("answers %s without asking which workflow to start", async request => {
  const w = await world(routingFacts()); try {
    w.script.push(call(), message("Here is what I found."));
    assert.deepEqual(answered(await w.send(w.request(undefined, request))).parts, [
      { kind: "text", runs: [{ kind: "plain", text: "Here is what I found." }] },
    ]);
    assert.equal(w.counts().tools, 1);
  } finally { await w.close(); }
});


it.each([false, true])("serves the edited FIFO across reload and drains it once after the active turn ends (Stop: %s)", async stop => {
  const w = await world(), entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const conversationId = w.create(), service = w.service();
  const app: DashboardApp = new Hono(), baseUrl = "http://127.0.0.1:3938";
  registerAssistantRoutes(app, service);
  const loadClient = () => createDashboardClient({ baseUrl, fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1:3938"); headers.set("origin", baseUrl);
    return app.request(url, { ...init, headers });
  } });
  const client = loadClient();
  const change: NonNullable<typeof client.assistantChangeTurn> = (operation, signal) => {
    if (client.assistantChangeTurn === undefined) assert.fail("missing served queue mutation");
    return client.assistantChangeTurn(operation, signal);
  };
  const read = (id: string) => {
    if (client.assistantConversation === undefined) assert.fail("missing served conversation read");
    return client.assistantConversation(id);
  };
  w.onBindings(() => { entered.resolve(); return held.promise; });
  const active = w.request(conversationId, "Active"), followup = w.request(conversationId, "First draft"), removed = w.request(conversationId, "Removed"), tail = w.request(conversationId, "Tail");
  const submit = (request: typeof active, expectedQueueRevision: number) => change({ operation: "enqueue", request, expectedQueueRevision });
  try {
    w.script.push(message("First answer"), message("Follow-up answer"), message("Tail answer"));
    assert.deepEqual(await submit(active, 0), { state: "updated" });
    await entered.promise;
    w.pickEffort("high");
    assert.deepEqual(await submit(followup, 1), { state: "updated" });
    assert.deepEqual(await submit(followup, 1), { state: "updated" });
    assert.deepEqual(await submit(removed, 2), { state: "updated" });
    assert.deepEqual(await submit(w.request(conversationId, "yes"), 3), { state: "refused", code: "ASSISTANT_CONVERSATION_BUSY" });
    assert.deepEqual(await change({ operation: "edit", conversationId, messageId: followup.messageId, expectedQueueRevision: 3, message: "Edited follow-up" }), { state: "updated" });
    assert.deepEqual(await change({ operation: "remove", conversationId, messageId: removed.messageId, expectedQueueRevision: 4 }), { state: "updated" });
    assert.deepEqual(await submit(tail, 5), { state: "updated" });
    const observed = (await read(conversationId)).turnQueue;
    assert.equal(observed?.activeId, active.messageId);
    assert.deepEqual(observed?.items.map(row => row.message), ["Edited follow-up", "Tail"]);
    assert.deepEqual((await loadClient().assistantConversation?.(conversationId))?.turnQueue, observed);
    assert.equal(w.counts().posts, 1);
    assert.deepEqual(await change({ operation: "stop", conversationId, messageId: followup.messageId }), { state: "refused", code: "ASSISTANT_CONVERSATION_STALE" });
    if (stop) assert.deepEqual(await change({ operation: "stop", conversationId, messageId: active.messageId }), { state: "updated" });
    w.pickEffort("light");
    held.resolve();
    await vi.waitFor(async () => {
      const chat = await read(conversationId);
      assert.equal(chat?.turnQueue?.activeId, null);
      assert.deepEqual(chat?.turnQueue?.items, []);
      assert.deepEqual(chat?.messages.filter(row => row.role === "operator").map(row => [row.id, row.delivery]),
        [[active.messageId, stop ? "refused" : "answered"], [followup.messageId, "answered"], [tail.messageId, "answered"]]);
    });
    assert.deepEqual(w.bodies.map(body => body.input.at(-1)), ["Active", "Edited follow-up", "Tail"].map(content => ({ role: "user", content })));
    assert.deepEqual(w.bodies.map(body => body.reasoning.effort), [ASSISTANT_PROVIDER_EFFORTS.medium, ASSISTANT_PROVIDER_EFFORTS.high, ASSISTANT_PROVIDER_EFFORTS.high]);
    assert.equal(w.counts().posts, 3);
  } finally { held.resolve(); await service.closeQueuedTurns(); await w.close(); }
});
it("settles measured serial/deduplicated calls and canonical run-backed parts, then reads repeats without effects", async () => {
  const w = await world();
  try {
    const input = w.request();
    w.script.push(call(), call(), body => {
      const output = body.input.at(-1); assert.ok(output && "type" in output && output.type === "function_call_output");
      const value = z.object({ person: z.string() }).parse(JSON.parse(output.output));
      return message(`*literal* ${value.person}`);
    });
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await w.send(input)), answer = result(envelope); assert.equal(answer.state, "answered"); if (answer.state !== "answered") assert.fail();
    assert.deepEqual(answer.reply.usage, { state: "measured", callCount: 3, inputTokens: 12, outputTokens: 6, totalTokens: 18 });
    assert.equal(answer.reply.parts[0]?.kind, "text"); assert.ok(JSON.stringify(answer.reply.parts).includes('"kind":"link"'));
    assert.deepEqual(w.counts(), { catalogs: 1, posts: 3, tools: 1, facts: 1, usageAttempts: 1 });
    const stored = await w.service().conversation(input.conversationId); assert.ok(stored);
    assert.deepEqual(stored.messages[1]?.payload.parts, answer.reply.parts);
    assert.deepEqual(stored.messages[1]?.payload.recording, { kind: "reply", acceptedMessageId: input.messageId });
    assert.equal(stored.messages[0]?.payload.recording.kind, "accepted-turn");
    const before = w.counts(); w.restart();
    const repeat = await w.send(input); assert.equal(repeat.kind, "delivery");
    if (repeat.kind !== "delivery") assert.fail(); assert.equal(repeat.receipt.delivery, "answered"); assert.deepEqual(repeat.usage, answer.reply.usage);
    assert.deepEqual(w.counts(), before);
    for (const raw of [String(EXECUTOR_EID), "Person", "PRIVATE"]) assert.equal(JSON.stringify(w.usageEvents()).includes(raw), false);
    assert.equal(JSON.stringify(w.bodies).includes(String(EXECUTOR_EID)), false);
  } finally { await w.close(); }
});
for (const tokens of [null, { input_tokens: -1, output_tokens: 2, total_tokens: 1 }]) it("retains unavailable real provider usage without inventing zero", async () => {
  const w = await world(); try {
    w.script.push(message("Answer", tokens)); const answer = result(await w.send()); assert.equal(answer.state, "answered"); if (answer.state !== "answered") assert.fail();
    assert.equal(answer.reply.usage.state, "unavailable"); assert.equal(answer.reply.usage.callCount, 1); assert.equal(w.usageEvents().length, 1);
  } finally { await w.close(); }
});
it("counts a failed posted call as missing and preserves unknown delivery before signal classification", async () => {
  const w = await world(); try {
    const input = w.request(), controller = new AbortController(); w.onPost(() => controller.abort()); w.script.push(partialTextStream("incomplete"));
    const envelope = await w.send(input, controller.signal); assert.equal(envelope.kind, "delivery"); if (envelope.kind !== "delivery") assert.fail();
    assert.equal(envelope.receipt.delivery, "delivery-unknown"); assert.equal(envelope.usage.state, "unavailable");
    assert.equal(w.usageEvents()[0]?.assistantUsage?.callCount, 1);
    const before = w.counts(); assert.equal((await w.send(input)).kind, "delivery"); assert.deepEqual(w.counts(), before);
  } finally { await w.close(); }
});
it("returns a fresh settled effect-free read refusal with real metadata and only explicit new-message retry", async () => {
  const w = await world(); try {
    const input = w.request(); w.refuseTool(); w.script.push(call(), message("No data"));
    const refusal = result(await w.send(input)); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, "ASSISTANT_READ_UNAVAILABLE"); assert.equal(refusal.canRetry, true); assert.ok(refusal.turn); assert.equal(refusal.turn.usage.callCount, 2);
    const before = w.counts(); assert.equal((await w.send(input)).kind, "delivery"); assert.deepEqual(w.counts(), before);
    const changed = result(await w.send({ ...input, message: "changed" })); assert.equal(changed.state, "no-reply"); if (changed.state !== "no-reply") assert.fail();
    assert.equal(changed.turn, null); assert.equal(changed.canRetry, false); assert.deepEqual(w.counts(), before);
  } finally { await w.close(); }
});
it("rejects miscomposed change tools before catalog/provider and records actual zero calls on accepted refusal", async () => {
  const w = await world(); try {
    Object.defineProperty(w.tool, "kind", { value: "change" });
    const refusal = result(await w.send()); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.canRetry, false); assert.deepEqual(refusal.turn?.usage, { state: "measured", callCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    assert.equal(w.counts().catalogs, 0); assert.equal(w.counts().posts, 0); assert.equal(w.counts().usageAttempts, 1);
  } finally { await w.close(); }
});
it("rolls back a local edit if the same turn cannot save its reply", async () => {
  const w = await world();
  try {
    const { database } = w.storage;
    database.exec("CREATE TABLE edit_fixture (value TEXT NOT NULL); INSERT INTO edit_fixture VALUES ('before')");
    let attempted = false;
    w.offerEdit({ kind: "change", tier: "write-local", name: "change_fixture", description: "Change the test value.",
      parameters: z.strictObject({ value: z.literal("after") }), output: AssistantChangeOutput, privacy: [],
      async change() {
        return () => {
          attempted = true;
          database.exec("UPDATE edit_fixture SET value='after'");
          return { kind: "text", runs: [{ kind: "value", previous: "before", value: "after" }] };
        };
      },
    });
    w.script.push(call("change_fixture", { value: "after" }));
    w.failHistory("write");
    const reply = await w.send();
    assert.equal(reply.kind, "delivery");
    assert.equal(attempted, true);
    assert.equal(database.prepare("SELECT value FROM edit_fixture").get()?.value, "before");
    assert.equal(w.counts().posts, 1);
  } finally { await w.close(); }
});
it("applies a prepared edit once, inside the transaction that settles its turn", async () => {
  const w = await world();
  try {
    const { database } = w.storage, input = w.request(), steps: { step: string; inTransaction: boolean; delivery: unknown }[] = [];
    const delivery = () => database.prepare("SELECT delivery FROM assistant_messages WHERE id=?").get(input.messageId)?.delivery;
    const record = (step: string) => { steps.push({ step, inTransaction: database.isTransaction, delivery: delivery() }); };
    w.offerEdit({ kind: "change", tier: "write-local", name: "change_fixture", description: "Change the test value.",
      parameters: z.strictObject({ value: z.literal("after") }), output: AssistantChangeOutput, privacy: [],
      async change() {
        record("prepared");
        return () => {
          record("applied");
          return { kind: "text", runs: [{ kind: "value", previous: "before", value: "after" }] };
        };
      },
    });
    w.script.push(call("change_fixture", { value: "after" }));
    answered(await w.send(input));
    assert.deepEqual(steps, [{ step: "prepared", inTransaction: false, delivery: "sending" }, { step: "applied", inTransaction: true, delivery: "sending" }]);
    assert.equal(delivery(), "answered");
  } finally { await w.close(); }
});
for (const fault of ["revision", "foreign", "unknown"] as const) it(`refuses ${fault} binding facts without guessing/downgrading a target`, async () => {
  const w = await world(); try {
    w.script.push(call(), body => {
      if (fault === "revision") w.changeRevision(); if (fault === "foreign") w.foreignInput();
      const output = body.input.at(-1); assert.ok(output && "type" in output && output.type === "function_call_output");
      const value = z.object({ person: z.string() }).parse(JSON.parse(output.output)); return message(fault === "unknown" ? "[[P99.g1]]" : value.person);
    });
    const refusal = result(await w.send()); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.canRetry, false); assert.ok(refusal.turn); assert.equal(refusal.turn.usage.callCount, 2);
  } finally { await w.close(); }
});
for (const fault of ["model", "owner", "epoch", "clear", "expiry"] as const) it(`holds ${fault} changes after provider dispatch without a retry right`, async () => {
  const w = await world();
  try {
    const input = w.request();
    w.onPost(() => {
      if (fault === "model") w.changeModel();
      if (fault === "owner") w.changeOwner();
      if (fault === "epoch") w.storage.changeEpoch();
      if (fault === "clear") {
        const expectedEditToken = historyEditToken(w.storage.history, input.conversationId, w.account.clock.now().toISOString());
        assert.equal(w.service().history({ operation: "clear", conversationId: input.conversationId, expectedRevision: 2, expectedEditToken }).state, "cleared");
      }
      if (fault === "expiry") w.account.clock.advanceWall(31 * 24 * 60 * 60 * 1000);
    });
    w.script.push(message("Late"));
    const envelope = await w.send(input);
    assert.equal(envelope.kind, "delivery");
    if (envelope.kind !== "delivery") assert.fail();
    assert.equal(envelope.receipt.delivery, "delivery-unknown");
    assert.equal(w.counts().usageAttempts, 1);
  } finally {
    await w.close();
  }
});
it.each([undefined, 1_800_000_000, "unverified provider text"])("keeps the provider usage-limit refusal with reset value %s", async resetsAt => {
  const w = await world(); try {
    const input = w.request();
    w.script.push(partialTextStream("Discard this incomplete answer") + `data: ${JSON.stringify({
      type: "error", code: "subscription_sharing_usage_limit_exceeded", resets_at: resetsAt,
    })}\n\n`);
    const refusal = result(await w.send(input));
    assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, "ASSISTANT_USAGE_LIMIT");
    assert.equal(refusal.canRetry, true);
    const stored = await w.service().conversation(input.conversationId);
    assert.equal(stored?.messages[0]?.code, "ASSISTANT_USAGE_LIMIT");
    assert.deepEqual(stored?.messages[1]?.payload.parts, typeof resetsAt === "number"
      ? [{ kind: "text", runs: [{ kind: "plain", text: "ChatGPT usage limit reached. Try again at 2027-01-15 08:00:00 UTC." }] }]
      : undefined);
    const account = w.account.service.readAccount();
    assert.equal(account.state === "connected" && account.planUsage, "limit-reached");
    assert.equal(w.counts().posts, 1);
  } finally { await w.close(); }
});
it("records returned usage before a later source-currentness refusal", async () => {
  const w = await world(); try {
    w.onBindings(() => w.changeModel()); w.script.push(message("Answer"));
    const refusal = result(await w.send()); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.canRetry, false); assert.equal(w.usageEvents()[0]?.assistantUsage?.state, "measured"); assert.equal(w.usageEvents()[0]?.assistantUsage?.callCount, 1);
  } finally { await w.close(); }
});
for (const invalidation of ["model", "account", "signal"] as const) it(`refuses ${invalidation} invalidated after the final inner check and before outer answer settlement`, async () => {
  const w = await world(), controller = new AbortController();
  let retirement: Promise<void> | undefined, invalidated = false;
  try {
    const input = w.request();
    w.onBindings(() => queueMicrotask(() => queueMicrotask(() => {
      invalidated = true;
      if (invalidation === "model") w.changeModel();
      if (invalidation === "account") retirement = w.account.service.close();
      if (invalidation === "signal") controller.abort();
    })));
    w.script.push(message("Retired answer"));
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await w.send(input, controller.signal));
    await retirement;
    assert.equal(invalidated, true);
    const refusal = result(envelope); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, invalidation === "signal" ? "ASSISTANT_CANCELLED" : "ASSISTANT_MODEL_CHANGED");
    assert.deepEqual(refusal.turn?.usage, { state: "measured", callCount: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    const stored = await w.service().conversation(input.conversationId); assert.ok(stored);
    assert.equal(stored.messages.length, 1); assert.equal(stored.messages[0]?.delivery, "refused");
    assert.equal(w.counts().posts, 1); assert.equal(w.counts().usageAttempts, 1); assert.equal(w.usageEvents().length, 1);
    const before = w.counts(), repeat = await w.send(input);
    assert.equal(repeat.kind, "delivery"); if (repeat.kind !== "delivery") assert.fail(); assert.equal(repeat.receipt.delivery, "refused");
    assert.deepEqual(w.counts(), before);
  } finally { await retirement; await w.close(); }
});
it("refuses a complete reply above 80k before committing parts that fit the storage budget", async () => {
  const w = await world();
  try {
    const input = w.request();
    w.personLabel("x");
    w.script.push(call(), body => {
      const output = body.input.at(-1);
      assert.ok(output && "type" in output && output.type === "function_call_output");
      const { person } = z.strictObject({ person: z.string() }).parse(JSON.parse(output.output));
      return message(person.repeat(276));
    });
    w.onBindings(async () => {
      const view = await w.service().conversation(input.conversationId), recording = view?.messages[0]?.payload.recording;
      assert.equal(recording?.kind, "accepted-turn");
      if (recording?.kind !== "accepted-turn") assert.fail();
      const table = createAssistantReferenceTable(recording.acceptedTurn.ordinal);
      const reference = table.issue("P", w.run().envelope.runId, "x", { expand: EXECUTOR_EID, version: w.run().version });
      const parts = resolveAssistantReply(reference.repeat(276), table, [assistantPersonBinding(table, reference, w.run())]);
      const stored = { parts, recording: { kind: "reply", acceptedMessageId: input.messageId } };
      const complete = { parts, acceptedTurn: recording.acceptedTurn, usage: { state: "measured", callCount: 2, inputTokens: 8, outputTokens: 4, totalTokens: 12 } };
      assert.ok(Buffer.byteLength(JSON.stringify(parts)) < 80_000);
      assert.ok(Buffer.byteLength(JSON.stringify(stored)) < 80_000);
      assert.ok(Buffer.byteLength(JSON.stringify(complete)) > 80_000);
      assert.equal(AssistantReplyPartsSchema.safeParse(parts).success, true);
      assert.equal(AssistantM1MessagePayloadSchema.safeParse(stored).success, true);
      assert.equal(AssistantReplySchema.safeParse(complete).success, false);
    });
    const refusal = result(AssistantM1RespondEnvelopeSchema.parse(await w.send(input)));
    assert.equal(refusal.state, "no-reply");
    if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, "ASSISTANT_LIMIT");
    assert.equal(refusal.canRetry, false);
    assert.deepEqual(refusal.turn?.usage, { state: "measured", callCount: 2, inputTokens: 8, outputTokens: 4, totalTokens: 12 });
    const stored = await w.service().conversation(input.conversationId);
    assert.ok(stored);
    assert.equal(stored.messages.length, 1);
    assert.equal(stored.messages[0]?.delivery, "refused");
    assert.equal(w.counts().posts, 2);
    assert.equal(w.counts().usageAttempts, 1);
    assert.equal(w.usageEvents().length, 1);
  } finally {
    await w.close();
  }
});
it.each([
  ["synchronous", false], ["synchronous", true], ["asynchronous", false], ["asynchronous", true],
] as const)("preserves a stored answer after %s logger failure (closure=%s)", async (mode, closure) => {
  const w = await world();
  try {
    const input = w.request(), cause = new Error("PRIVATE_LOG_CANARY");
    const error = closure ? new ChatGptResourceClosureUnprovedError(cause) : cause;
    w.logFailure(() => {
      if (mode === "synchronous") throw error;
      const commit = Promise.reject(error);
      void commit.catch(() => {});
      return commit;
    });
    w.script.push(message("Answer"));
    const envelope = await w.send(input), answer = result(envelope);
    assert.equal(answer.state, "answered"); if (answer.state !== "answered") assert.fail();
    assert.deepEqual(envelope.diagnostic, { code: closure ? "CHATGPT_RESOURCE_CLOSURE_UNPROVED" : "ASSISTANT_USAGE_LOG_UNAVAILABLE" });
    assert.equal(JSON.stringify(envelope).includes("PRIVATE_LOG_CANARY"), false); assert.equal(w.counts().usageAttempts, 1);
    assert.deepEqual((await w.service().conversation(input.conversationId))?.messages[1]?.payload.parts, answer.reply.parts);
    assert.equal(w.usageEvents().length, 0);
    const before = w.counts(), repeat = await w.send(input);
    assert.equal(repeat.kind, "delivery"); if (repeat.kind !== "delivery") assert.fail();
    assert.equal(repeat.receipt.delivery, "answered"); assert.deepEqual(repeat.usage, answer.reply.usage);
    assert.deepEqual(w.counts(), before);
  } finally { await w.close(); }
});

it("returns stored pending accounting before selected-model, facts or provider work", async () => {
  const w = await world(); try {
    const input = w.request(), timestamp = w.account.clock.now().toISOString();
    w.storage.history.accept({ conversationId: input.conversationId, messageId: input.messageId, expectedRevision: input.expectedRevision,
      text: input.message, modelText: input.message, subjectRef: null, attachments: [], proposalAnswer: null, now: timestamp });
    w.changeModel(); w.restart();
    const before = w.counts(), envelope = await w.send(input);
    assert.equal(envelope.kind, "delivery"); if (envelope.kind !== "delivery") assert.fail();
    assert.equal(envelope.receipt.delivery, "sending"); assert.deepEqual(envelope.usage, { state: "pending" });
    assert.deepEqual(w.counts(), before);
  } finally { await w.close(); }
});
for (const operation of ["read", "write"] as const) it(`keeps ${operation} failure explicit without guessing stored delivery or retry`, async () => {
  const w = await world(); try {
    const input = w.request(); w.onBindings(() => w.failHistory(operation)); w.script.push(message("Answer"));
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await w.send(input));
    assert.equal(envelope.kind, "delivery"); if (envelope.kind !== "delivery") assert.fail();
    assert.equal(envelope.receipt.delivery, "delivery-unknown"); assert.equal(envelope.history.state, "unavailable");
    assert.equal(envelope.receipt.revision, operation === "read" ? 3 : 2);
    assert.equal(w.counts().usageAttempts, 1); assert.equal(JSON.stringify(envelope).includes("PRIVATE_HISTORY_CANARY"), false);
    assert.equal(w.storage.history.conversation(input.conversationId, w.account.clock.now().toISOString())?.messages[0]?.delivery, operation === "read" ? "answered" : "sending");
  } finally { await w.close(); }
});
it.each([
  [message("x"), "ASSISTANT_HISTORY_FULL", false],
  ['data: {"type":"error","code":"subscription_sharing_usage_limit_exceeded","resets_at":1800000000}\n\n', "ASSISTANT_USAGE_LIMIT", true],
] as const)("settles a refusal after atomically rolling back an undeliverable reply", async (providerReply, reason, canRetry) => {
  const w = await world(); try {
    const timestamp = w.account.clock.now().toISOString(), a = randomUUID(), b = randomUUID();
    const base = { operation: "import" as const, draft: "", composer: "", notice: null };
    const rows = (count: number) => Array.from({ length: count }, () => ({ messageId: randomUUID(), role: "assistant" as const, text: "x".repeat(8000) }));
    w.storage.history.apply({ ...base, conversationId: a, title: "A", total: 200, start: 1, messages: rows(200) }, timestamp);
    w.storage.history.apply({ ...base, conversationId: b, title: "B", total: 49, start: 1, messages: rows(49) }, timestamp);
    w.storage.history.apply({ operation: "draft", conversationId: b, draft: "x".repeat(4000), composer: "x".repeat(3997) }, timestamp);
    const input = w.request(b, "x"); w.script.push(providerReply);
    const refusal = result(await w.send(input)); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, reason); assert.equal(refusal.canRetry, canRetry); assert.equal(refusal.turn?.usage.callCount, 1);
    const stored = await w.service().conversation(b); assert.ok(stored);
    assert.equal(stored.messages.length, 50); assert.equal(stored.messages.at(-1)?.delivery, "refused"); assert.equal(w.counts().usageAttempts, 1);
  } finally { await w.close(); }
});
