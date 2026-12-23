import assert from "node:assert/strict";
import { it } from "vitest";
import { assertScenarioBudget, runAssistantScenario, type AssistantScenario } from "../../support/helpers/assistant-scenario.js";
import { first, lookup, pdfBatch, plan, reply, states } from "./scenarios/chain-steps.js";
import { pdf } from "./scenarios/pdf-batch.js";

const contact = { ...pdfBatch, entries: ["[[A1.g1]]"] };
const retryScenarios: readonly AssistantScenario[] = [false, true].map(leftOut => ({
  name: leftOut ? "Retry asks for the missing PDF" : "Retry asks which workflow to use for the corrected PDF",
  chain: true,
  pdfRoster: "saved",
  budget: { largestRequest: 3000, total: 6000 },
  turns: [{
    message: "Dry run the attached form, then look up a person, then file the form. Use Emergency Contact. Skip OnBase.",
    uploads: [pdf("form.pdf", 1)],
    provider: [plan({ ...contact, dryRun: true }, lookup(first), contact)],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]); },
  }, {
    message: "yes", provider: [], failLookup: first,
    check(observation) {
      assert.deepEqual(states(observation), ["done", "failed", "skipped"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "Here is the correction.", provider: ["Noted."],
    ...(leftOut ? { attachmentsLeftOut: true as const } : { uploads: [pdf("form.pdf", 2)] }),
    check(observation) { assert.equal(observation.proposalStarts, 1); },
  }, {
    message: "Retry", provider: [],
    check(observation) {
      assert.equal(observation.proposalStarts, 1);
      assert.deepEqual(states(observation), ["done", "done", "failed"]);
      const text = leftOut ? "Attach the PDFs to start Emergency Contact." : "Which workflow should I use for these PDFs?";
      assert.deepEqual(reply(observation).at(-1), { kind: "text", runs: [{ kind: "plain", text }] });
    },
  }],
} satisfies AssistantScenario));

it.each(retryScenarios)("$name", async scenario => {
  const measured = await runAssistantScenario(scenario);
  console.info(`assistant-scenario | ${scenario.name} | ${measured.largestRequest} | ${measured.total}`);
  assertScenarioBudget(scenario.name, scenario.budget, measured);
});
