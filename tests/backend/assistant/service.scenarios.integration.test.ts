import assert from "node:assert/strict";
import { z } from "zod";
import { createAssistantChains } from "../../../src/backend/assistant/chains.js";
import { createAssistantReferenceTable } from "../../../src/backend/assistant/references.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../src/backend/storage/sqlite/assistant-chains.js";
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

it("stops the next lookup when cancellation follows the first completion", async () => {
  const at = "2026-10-12T12:00:00.000Z";
  const history = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  using database = history.database;
  const { sessions } = history.proposals();
  for (const statement of [...ASSISTANT_CHAIN_STATEMENTS, ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements]) database.exec(statement);
  const repository = createAssistantChainRepository({ database, profileId: history.profileId, read: history.outer,
    mutate: (_table, work) => history.outer(work).result });
  const controller = new AbortController(), conversationId = history.create();
  const accepted = history.history.accept(history.input(conversationId));
  assert.ok(accepted.state === "accepted");
  const { clock, owner } = typedProposalFixture(history, at);
  const chains = createAssistantChains({
    store: { ...repository, recordProgress(input) {
      const chain = repository.recordProgress(input);
      if (input.step?.state === "done") queueMicrotask(() => controller.abort());
      return chain;
    } },
    clock, proposals: owner, readClaim: id => sessions.byAction(id), atomic: history.outer,
    session: { start: async () => assert.fail() }, runs: { read: () => assert.fail() },
    attachment: () => undefined, label: () => assert.fail(),
    plugins: () => [{ domain: "people", tools: [{ kind: "read", tier: "read", name: "find_people", description: "Lookup",
      parameters: z.strictObject({ query: z.string() }), output: z.strictObject({ people: z.array(z.never()), morePeople: z.boolean() }),
      privacy: [], invoke: async () => ({ people: [], morePeople: false }) }] }],
  });
  const result = await chains.propose({ steps: ["first", "second"].map(query => ({ kind: "lookup", query })) }, accepted,
    { signal: controller.signal, conversationId, operatorText: "Look up both", actorId: LOCAL_OPERATOR_ACTOR_ID,
      references: createAssistantReferenceTable(1), assertCurrent() {}, assertRetainedCurrent() {} }, () => assert.fail());
  assert.equal(result.modelText, "Chain stopped.");
  assert.deepEqual(chains.latest(conversationId)?.steps.map(step => step.state), ["done", "stopped"]);
});
