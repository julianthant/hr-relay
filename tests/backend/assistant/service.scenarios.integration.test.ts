import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAssistantChains } from "../../../src/backend/assistant/chains.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../src/backend/storage/sqlite/assistant-chains.js";
import type { AssistantReplyPart } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";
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

function chainFixture() {
  const at = "2026-10-12T12:00:00.000Z";
  const history = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  const { database } = history;
  const { sessions } = history.proposals();
  for (const statement of [...ASSISTANT_CHAIN_STATEMENTS, ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements]) database.exec(statement);
  const repository = createAssistantChainRepository({ database, profileId: history.profileId, read: history.outer,
    mutate: (_table, work) => history.outer(work).result });
  const controller = new AbortController(), conversationId = history.create();
  const accepted = history.history.accept(history.input(conversationId));
  assert.ok(accepted.state === "accepted");
  return { database, repository, controller, conversationId, accepted, sessions, history, at, ...typedProposalFixture(history, at) };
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
  assert.equal(result.modelText, "Chain finished.");
  assert.deepEqual(chains.latest(conversationId)?.steps[0]?.events.map(event => event.phase), ["started", "runs", "done"]);
}

it("finishes an approved save before cancellation queued after its result", () => saveStop("completed"));
it("enters the approved step before a nested stop from approval", () => saveStop("approval"));
it("records a successful save when the turn aborts before resumption", () => saveStop("result"));

async function saveStop(timing: "completed" | "approval" | "result") {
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
  } = await chains.propose({ steps: [{ kind: "start", workflow: "separations", entries: ["4502"], dryRun: true }] },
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
  const result = await chains.answer(chain, yes, { ...context, operatorText: "Yes" });
  assert.equal(stateAtStop, timing === "completed" ? "done" : "running");
  assert.equal(stepAtStop, stateAtStop);
  assert.equal(chains.latest(conversationId)?.state, "done");
  assert.equal(result.modelText, "Chain finished.");
  assert.deepEqual(chains.latest(conversationId)?.steps[0]?.events.map(event => event.phase), ["proposal", "approved", "started", "done"]);
}
