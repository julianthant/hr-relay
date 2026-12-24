import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAssistantM1Service } from "../../../src/backend/assistant/service.js";
import { AssistantChangeOutput } from "../../../src/backend/assistant/plugins/plugin.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { AssistantChainProgressSchema, AssistantInferenceResultSchema, AssistantReplyPartsSchema, type AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { assistantChainPlugin, createAssistantChains } from "../../../src/backend/assistant/chains.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../src/backend/storage/sqlite/assistant-chains.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../support/helpers/assistant-typed-proposals.js";
import { it } from "vitest";
import { assertScenarioBudget, runAssistantScenario } from "../../support/helpers/assistant-scenario.js";
import { activity, busyActivity } from "./scenarios/activity.js";
import { personLookup, scenarios } from "./scenarios/conversations.js";
import { fullAccess } from "./scenarios/full-access.js";
import { navigation } from "./scenarios/navigation.js";
import { guardScenarios } from "./scenarios/guard.js";
import { failurePatterns } from "./scenarios/failure-patterns.js";
import { pdfBatchScenarios } from "./scenarios/pdf-batch.js";
import { chainScenarios } from "./scenarios/chains.js";
import { assertCrossCheckScenario } from "./scenarios/separations-cross-check.js";
import { assertSaveDecisionScenario, saveDecisionScenarios } from "./scenarios/save-decision.js";

it.each([...scenarios, fullAccess, activity, busyActivity, navigation, ...guardScenarios, failurePatterns, ...chainScenarios, ...pdfBatchScenarios])("$name", async scenario => {
  const measured = await runAssistantScenario(scenario);
  console.info(`assistant-scenario | ${scenario.name} | ${measured.largestRequest} | ${measured.total}`);
  assertScenarioBudget(scenario.name, scenario.budget, measured);
});

it.each([false, true])("checks 45 tracker rows under a 20-run limit and reports only differences and missing rows (Stop %s)", assertCrossCheckScenario);
it.each(saveDecisionScenarios)("save decision conversation: %s", assertSaveDecisionScenario);

it("fails either budget below the measured conversation and names its biggest contributors", async () => {
  const measured = await runAssistantScenario(personLookup);
  for (const limit of ["largestRequest", "total"] as const) {
    assert.throws(() => assertScenarioBudget(personLookup.name, { ...measured, [limit]: measured[limit] - 1 }, measured), error => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`largest request ${measured.largestRequest}`));
      assert.ok(error.message.includes(`scenario total ${measured.total}`));
      assert.ok(error.message.includes(`exceeded ${limit}`));
      assert.match(error.message, /tool namespace \(\d+\), fixed prompt \(\d+\), tool result relay\.read_person \(call-1\) \(\d+\)/u);
      return true;
    });
  }
});

function chainStorage() {
  const at = "2026-10-12T12:00:00.000Z";
  const history = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  const { database } = history;
  const { sessions } = history.proposals();
  for (const statement of [...ASSISTANT_CHAIN_STATEMENTS, ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements]) database.exec(statement);
  const repository = createAssistantChainRepository({ database, profileId: history.profileId, read: history.outer,
    mutate: (_table, work) => history.outer(work).result });
  return { database, repository, sessions, history, at, ...typedProposalFixture(history, at) };
}

function chainFixture() {
  const storage = chainStorage();
  const { history } = storage;
  const controller = new AbortController(), conversationId = history.create();
  const accepted = history.history.accept(history.input(conversationId));
  assert.ok(accepted.state === "accepted");
  return { ...storage, controller, conversationId, accepted };
}

it("stops the next lookup when cancellation follows the first completion", () => lookupStop("completion"));
it("advances the lookup before a nested stop from the tool", () => lookupStop("tool"));

async function lookupStop(timing: "completion" | "tool") {
  const fixture = chainFixture();
  using _database = fixture.database;
  const { repository, controller, conversationId, accepted, sessions, history, clock, owner } = fixture;
  let statesAtStop: string[] | undefined;
  function stop() {
    statesAtStop = repository.latest(conversationId)?.steps.map(step => step.state);
    controller.abort();
  }
  const chains = createAssistantChains({
    store: { ...repository, recordProgress(input) {
      const chain = repository.recordProgress(input);
      if (timing === "completion" && input.step?.state === "done") queueMicrotask(stop);
      return chain;
    } },
    clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => assert.fail() }, runs: { read: () => assert.fail() },
    attachment: () => undefined, label: () => assert.fail(),
    plugins: () => [{ domain: "people", tools: [{ kind: "read", tier: "read", name: "find_people", description: "Lookup",
      parameters: z.strictObject({ query: z.string() }), output: z.strictObject({ people: z.array(z.never()), morePeople: z.boolean() }),
      privacy: [], invoke: async () => {
        if (timing === "tool" && repository.latest(conversationId)?.steps[0]?.state === "running") queueMicrotask(() => queueMicrotask(stop));
        return { people: [], morePeople: false };
      } }] }],
  });
  const result = await chains.propose({ steps: ["first", "second"].map(query => ({ kind: "lookup", query })) }, accepted,
    { signal: controller.signal, conversationId, operatorText: "Look up both", actorId: LOCAL_OPERATOR_ACTOR_ID,
      references: createAssistantReferenceTable(1), assertCurrent() {}, assertRetainedCurrent() {} }, () => assert.fail());
  assert.deepEqual(statesAtStop, ["done", "running"]);
  assert.equal(result.modelText, "Chain stopped.");
  assert.deepEqual(chains.latest(conversationId)?.steps.map(step => step.state), ["done", "stopped"]);
}

it("finishes the session before a stop queued after its final wait", () => sessionStop("finished"));
it("keeps the persisted stop while the session is waiting", () => sessionStop("waiting"));

async function sessionStop(timing: "finished" | "waiting") {
  const fixture = chainFixture();
  using _database = fixture.database;
  const { repository, controller, conversationId, accepted, sessions, history, clock, owner, run, at } = fixture;
  const queued = run(false);
  const completed = RunRecordSchema.parse({ ...queued, version: 2, claimGeneration: 1, updatedAt: at,
    lifecycle: { state: "terminal", outcome: "done", endedAt: at },
    completion: { kind: "done", resultDigest: "a".repeat(64), schemaVersion: 1, expectedVersion: 1, authorizedAt: at,
      claim: { workerId: "scenario-worker", claimGeneration: 1 } } });
  let stateAtStop: string | undefined;
  const chains = createAssistantChains({
    store: repository, clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => [queued] },
    onRunChange(runId) {
      queueMicrotask(() => chains.stopRun(runId));
      return () => {};
    },
    runs: { read(runId) {
      if (timing === "waiting") return { state: "present", run: queued, disposition: "live" };
      queueMicrotask(() => queueMicrotask(() => {
        chains.stopRun(runId);
        stateAtStop = chains.latest(conversationId)?.state;
      }));
      return { state: "present", run: completed, disposition: "live" };
    } },
    attachment: () => undefined, label: () => "Person Lookup", plugins: () => [],
  });
  const result = await chains.propose({ steps: [{ kind: "session", workflow: "person-lookup", entry: "Synthetic lookup" }] }, accepted,
    { signal: controller.signal, conversationId, operatorText: "Look up", actorId: LOCAL_OPERATOR_ACTOR_ID,
      references: createAssistantReferenceTable(1), assertCurrent() {}, assertRetainedCurrent() {} }, workflow => workflow);
  if (timing === "waiting") {
    assert.equal(result.modelText, "Chain stopped.");
    assert.equal(chains.latest(conversationId)?.state, "stopped");
    assert.deepEqual(chains.latest(conversationId)?.steps[0]?.events.map(event => event.phase), ["started", "runs", "stopped"]);
    return;
  }
  assert.equal(stateAtStop, "done");
  assert.equal(result.modelText, "Chain done.");
  assert.deepEqual(chains.latest(conversationId)?.steps[0]?.events.map(event => event.phase), ["started", "runs", "done"]);
}

it.each([{ count: 21, more: "1 more run is in Queue." }, { count: 22, more: "2 more runs are in Queue." }])("serves a stopped plan that started $count runs", ({ count, more }) => {
  const fixture = chainFixture();
  using _database = fixture.database;
  const { repository, conversationId, sessions, history, clock, owner, run, at } = fixture;
  const queued = run(false);
  const chains = createAssistantChains({
    store: repository, clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => assert.fail() }, attachment: () => undefined, label: () => "Person Lookup", plugins: () => [],
    runs: { read: runId => ({ state: "present", run: RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, runId } }), disposition: "live" }) },
  });
  const operation = { kind: "session" as const, workflow: "person-lookup", entries: [["Synthetic lookup"]] };
  const chain = repository.create({ id: randomUUID(), conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID, at,
    steps: [1, 2, 3].map(() => ({ id: randomUUID(), kind: "read-only", operation })) });
  const runIds = Array.from({ length: count }, () => RunIdSchema.parse(randomUUID()));
  const started = [runIds.slice(0, 20), runIds.slice(20)];
  const parts = chains.render({ ...chain, state: "stopped", steps: chain.steps.map((step, index) => index === 2 ? { ...step, state: "stopped" as const }
    : { ...step, state: "done" as const, events: [{ phase: "runs" as const, at: IsoInstantSchema.parse(at), runIds: started[index] }] }) });
  assert.equal(AssistantChainProgressSchema.safeParse({ id: chain.id, state: "stopped", parts }).success, true);
  assert.deepEqual(parts.map(({ kind }) => kind), ["plan", ...Array.from({ length: 20 }, () => "session"), "text", "text"]);
  assert.deepEqual(parts.slice(-2), [more, "Stopped."].map(text => ({ kind: "text", runs: [{ kind: "plain", text }] })));
});

it("keeps the file stop visible when 40 runs have started", () => {
  const fixture = chainFixture();
  using _database = fixture.database;
  const { repository, conversationId, sessions, history, clock, owner, run, at } = fixture;
  const queued = run(false);
  const chains = createAssistantChains({
    store: repository, clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => assert.fail() }, attachment: () => undefined, label: () => "Person Lookup", plugins: () => [],
    runs: { read: runId => ({ state: "present", run: RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope, runId } }), disposition: "live" }) },
  });
  const operation = { kind: "session" as const, workflow: "person-lookup", entries: [["Synthetic lookup"]] };
  const chain = repository.create({ id: randomUUID(), conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID, at,
    steps: [{ id: randomUUID(), kind: "read-only", operation }, { id: randomUUID(), kind: "read-only", operation },
      { id: randomUUID(), kind: "saving", operation: { kind: "start", workflow: "separations", entries: [["4502"]], dryRun: false } }] });
  const runIds = Array.from({ length: 40 }, () => RunIdSchema.parse(randomUUID()));
  const started = [runIds.slice(0, 20), runIds.slice(20)];
  const parts = chains.render({ ...chain, state: "stopped", steps: chain.steps.map((step, index) => index === 2 ? { ...step, state: "stopped" as const,
    events: [{ phase: "stopped" as const, reason: "files-changed" as const }] }
    : { ...step, state: "done" as const, events: [{ phase: "runs" as const, at: IsoInstantSchema.parse(at), runIds: started[index] ?? assert.fail() }] }) });
  assert.equal(AssistantReplyPartsSchema.safeParse(parts).success, true);
  assert.equal(AssistantChainProgressSchema.safeParse({ id: chain.id, state: "stopped", parts }).success, true);
  assert.deepEqual(parts.map(({ kind }) => kind), ["plan", ...Array.from({ length: 20 }, () => "session"), "text", "text"]);
  assert.deepEqual(parts.slice(-2), ["20 more runs are in Queue.", "Stopped because a newer message changes the files."]
    .map(text => ({ kind: "text", runs: [{ kind: "plain", text }] })));
});

it("finishes an approved save before cancellation queued after its result", () => saveStop("completed"));
it("enters the approved step before a nested stop from approval", () => saveStop("approval"));
it("records a successful save when the turn aborts before resumption", () => saveStop("result"));

it("asks again on Retry when a file is removed after stopping the approved step", () => saveStop("correction"));

it("asks again for every unfinished saving step on Retry after a file stop", () => saveStop("multiple"));

function assertFileStop(chains: ReturnType<typeof createAssistantChains>, conversationId: string, at: string, parts: readonly AssistantReplyPart[]) {
  const stopped = chains.latest(conversationId);
  assert.ok(stopped?.state === "stopped");
  assert.deepEqual(stopped.steps[0]?.events.map(event => event.phase), ["proposal", "approved", "stopped"]);
  assert.deepEqual(stopped.steps[0]?.events.at(-1), { phase: "stopped", reason: "files-changed", at });
  assert.equal(stopped.steps[0]?.failureReason, null);
  assert.deepEqual(chains.render(stopped), parts);
  return stopped;
}

async function saveStop(timing: "completed" | "approval" | "result" | "correction" | "multiple") {
  const fixture = chainFixture();
  using _database = fixture.database;
  const { repository, controller, conversationId, accepted, sessions, history, clock, owner, at } = fixture;
  let stateAtStop: string | undefined;
  const chains = createAssistantChains({
    store: repository, clock, readClaim: id => sessions.byAction(id), atomic: history.outer,
    proposals: { ...owner, hasCurrentChainAnswer: () => true,
      answerChain(attempt, signal, check, approve) {
        if (timing !== "approval") return owner.answerChain(attempt, signal, check, approve);
        return owner.answerChain(attempt, signal, check, approve).then(failure => {
          queueMicrotask(() => queueMicrotask(stop));
          return failure;
        });
      },
      async runChainStep() {
        if (timing === "completed") queueMicrotask(() => queueMicrotask(stop));
        if (timing === "result") queueMicrotask(stop);
        return { runIds: [], duplicateParts: [] };
      },
    },
    session: { start: async () => assert.fail() }, runs: { read: () => assert.fail() },
    attachment: () => undefined, label: () => "Separations", plugins: () => [owner.plugin],
  });
  let stepAtStop: string | undefined;
  function stop() {
    controller.abort();
    const saved = repository.latest(conversationId);
    stateAtStop = saved?.state;
    stepAtStop = saved?.steps[0]?.state;
  }
  const context = { signal: controller.signal, conversationId, operatorText: "Prepare separations", actorId: LOCAL_OPERATOR_ACTOR_ID,
    references: createAssistantReferenceTable(1), assertCurrent() {}, assertRetainedCurrent() {} } as const;
  const preview: {
    modelText: string;
    parts: AssistantReplyPart[];
    chainId?: string;
    drafts?: Parameters<typeof chains.issue>[1];
  } = await chains.propose({ steps: (timing === "multiple" ? ["4502", "4503"] : ["4502"]).map(entry => ({
    kind: "start", workflow: "separations", entries: [entry], dryRun: true,
  })) },
    accepted, context, workflow => workflow);
  assert.ok(preview.chainId !== undefined && preview.drafts !== undefined);
  const renderedMessageId = randomUUID();
  assert.ok(history.history.settle(accepted, { delivery: "answered",
    usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: renderedMessageId, kind: "answer", parts: preview.parts, modelText: preview.modelText } }, at));
  chains.issue(preview.chainId, preview.drafts, { conversationId, renderedMessageId,
    sourceMessageId: accepted.acceptedTurn.messageId, revision: history.revision(conversationId) });
  const shown = owner.open(conversationId)?.snapshot;
  const chain = chains.latest(conversationId);
  assert.ok(shown && chain);
  const yes = history.history.accept({ ...history.input(conversationId, "Yes"), proposalAnswer: {
    proposalId: shown.id, proposalRevision: shown.revision, renderedMessageId, renderedDigest: shown.renderedDigest } });
  assert.ok(yes.state === "accepted");
  const messageId = randomUUID();
  const correction = timing === "correction" || timing === "multiple";
  if (correction) {
    assert.ok(history.history.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request: {
      conversationId, messageId, message: "Correction", attachmentsLeftOut: true, expectedRevision: history.revision(conversationId),
    } }, at, { slug: "gpt-6.1-sol", effort: "medium" }));
  }
  const result = await chains.answer(chain, yes, { ...context, operatorText: "Yes" });
  if (correction) {
    const stopped = assertFileStop(chains, conversationId, at, result.parts);
    assert.ok(history.history.changeQueue({ operation: "remove", conversationId, messageId, expectedQueueRevision: 1 }, at));
    assert.ok(history.history.settle(yes, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      reply: { id: randomUUID(), kind: "answer", parts: result.parts, modelText: result.modelText } }, at));
    const retry = history.history.accept(history.input(conversationId, "Retry"));
    assert.ok(retry.state === "accepted");
    const review: { modelText: string; drafts?: Parameters<typeof chains.issue>[1] } =
      await chains.retry(stopped, retry, { ...context, operatorText: "Retry" });
    assert.equal(review.modelText, "Prepared chain steps for typed yes.");
    assert.ok("drafts" in review);
    assert.deepEqual(review.drafts?.map(draft => draft.stepId), stopped.steps.map(step => step.id));
    assert.equal(fixture.submitted.length, 0);
    return;
  }
  assert.equal(stateAtStop, timing === "completed" ? "done" : "running");
  assert.equal(stepAtStop, stateAtStop);
  assert.equal(chains.latest(conversationId)?.state, "done");
  assert.equal(result.modelText, "Chain done.");
  assert.deepEqual(chains.latest(conversationId)?.steps[0]?.events.map(event => event.phase), ["proposal", "approved", "started", "done"]);
}

it("starts the next inference before a nested Stop from a read", () => stopAtResult("read"));
it("issues the durable chain preview before a late Stop", () => stopAtResult("chain"));
it("records the model reply before a late Stop from bindings", () => stopAtResult("message"));
it("applies the change callback before a late Stop", () => stopAtResult("change"));

async function stopAtResult(kind: "read" | "chain" | "message" | "change") {
  const fixture = chainStorage();
  using _database = fixture.database;
  const { history, repository, clock, owner, sessions } = fixture;
  const conversationId = history.create(), messageId = randomUUID();
  const model = "gpt-6.1-sol", catalog = { models: [{ slug: model, displayName: "Synthetic" }] };
  const authority = { revision: 1, attemptGeneration: 1, availability: "available" } as const;
  const usage = { state: "measured", inputTokens: 4, outputTokens: 2, totalTokens: 6 } as const;
  const chains = createAssistantChains({
    store: repository, clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => assert.fail() }, runs: { read: () => assert.fail() },
    attachment: () => undefined, label: () => "Separations", plugins: () => [owner.plugin],
  });
  let calls = 0, edits = 0, callsAtStop = 0, editsAtStop = 0;
  let stopResult: unknown, previewAtStop: string | undefined;
  function stop() {
    callsAtStop = calls;
    editsAtStop = edits;
    previewAtStop = repository.latest(conversationId)?.state;
    stopResult = service.changeTurn({ operation: "stop", conversationId, messageId });
  }
  function afterSettlement() {
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(stop))));
  }
  const service = createAssistantM1Service({
    history: () => history.history, atomic: history.outer, clock, actorId: LOCAL_OPERATOR_ACTOR_ID,
    owner: () => ({ profileId: history.profileId(), epoch: history.epoch() }),
    selectedModel: () => ({ preference: { slug: model, effort: "medium" }, assertCurrent() {} }),
    facts: () => assistantWorkflowFacts([]), runReferenceLabel: () => "Synthetic", debugEvents: { emit() {} },
    proposals: owner, chains: { ...chains, propose: (input, attempt, context, select) => chains.propose(input, attempt, context, select).then(progress => {
      afterSettlement();
      return progress;
    }) },
    account: {
      readAuthority: async () => authority, revalidateAuthority: () => true, readAssistantModels: () => catalog,
      listAssistantModels: async () => ({ catalog, authority }),
      async inferAssistant() {
        calls++;
        const output = kind === "message" || calls > 1
          ? { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Ready" }] }
          : { type: "function_call", namespace: "relay", name: kind === "chain" ? "propose_chain" : `${kind}_fixture`, call_id: randomUUID(),
            arguments: JSON.stringify(kind === "chain" ? { steps: [{ kind: "start", workflow: "separations", entries: ["4502"], dryRun: true }] } : { query: "value" }) };
        return AssistantInferenceResultSchema.parse({ responseId: randomUUID(), model, usage, output: [output] });
      },
    },
    tools: () => ({
      plugins: [assistantChainPlugin(), { domain: "fixture", tools: [
        { kind: "read", tier: "read", name: "read_fixture", description: "Read a value", parameters: z.strictObject({ query: z.literal("value") }),
          output: z.strictObject({}), privacy: [], async invoke() {
            queueMicrotask(() => queueMicrotask(stop));
            return {};
          } },
        { kind: "change", tier: "write-local", name: "change_fixture", description: "Change a value", parameters: z.strictObject({ query: z.literal("value") }),
          output: AssistantChangeOutput, privacy: [], async change() {
            afterSettlement();
            return (): AssistantReplyPart => {
              edits++;
              return { kind: "text", runs: [{ kind: "plain", text: "Changed" }] };
            };
          } },
      ] }],
      bindings() {
        afterSettlement();
        return [];
      },
    }),
  });
  const request = { conversationId, messageId, message: "Prepare", expectedRevision: history.revision(conversationId) };
  const envelope = await service.respond(request, new AbortController().signal);
  assert.ok(envelope.kind === "result");
  assert.equal(callsAtStop, kind === "read" ? 2 : 1);
  assert.equal(calls, callsAtStop);
  if (kind === "read") {
    assert.deepEqual(stopResult, { state: "updated" });
    assert.ok(envelope.result.state === "no-reply");
    assert.equal(envelope.result.reason, "ASSISTANT_CANCELLED");
    assert.deepEqual(envelope.result.turn?.usage, { state: "measured", callCount: 2, inputTokens: 8, outputTokens: 4, totalTokens: 12 });
  } else {
    assert.deepEqual(stopResult, { state: "refused", code: "ASSISTANT_CONVERSATION_STALE" });
    assert.ok(envelope.result.state === "answered");
    assert.deepEqual(envelope.result.reply.usage, { ...usage, callCount: 1 });
  }
  if (kind === "change") assert.equal(editsAtStop, 1);
  if (kind === "chain") {
    assert.equal(previewAtStop, "waiting-for-yes");
    assert.equal(repository.latest(conversationId)?.steps[0]?.state, "waiting-for-yes");
    assert.equal(owner.open(conversationId)?.snapshot.chainSteps?.length, 1);
  }
  const repeat = await service.respond(request, new AbortController().signal);
  assert.ok(repeat.kind === "delivery");
  assert.ok(repeat.usage.state === "measured");
  assert.equal(repeat.usage.callCount, callsAtStop);
}
