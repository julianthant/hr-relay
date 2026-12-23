import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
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

it.each(["corrected", "omitted", "unchanged"])("checks for a newer file between approved steps (%s)", async kind => {
  const correction = kind !== "unchanged";
  const scenario: AssistantScenario = {
    name: `Approved PDF plan with ${kind} file`, chain: true, pdfRoster: "saved", budget: { largestRequest: 4200, total: 11000 },
    turns: [{
      message: "Dry run the attached form, then look up a person, then file the form. Use Emergency Contact. Skip OnBase.",
      uploads: [pdf("original.pdf", 1)],
      provider: [plan({ ...contact, dryRun: true }, lookup(first), contact)],
      check(observation) {
        assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]);
        assert.match(JSON.stringify(reply(observation)), /original\.pdf/u);
      },
    }, {
      message: "yes",
      provider: kind === "corrected" ? [{ tool: "propose_workflow_start", args: {
        workflow: "emergency-contact", dryRun: false, entries: ["[[A2.g1]]"],
      } }, "Ready for review."] : [],
      async duringLookup({ service, conversationId, signal }) {
        if (!correction) return;
        const view = await service.conversation(conversationId);
        assert.ok(view?.turnQueue?.activeId);
        const request = { conversationId, messageId: randomUUID(), expectedRevision: view.revision };
        if (kind === "omitted") {
          assert.deepEqual(service.changeTurn({ operation: "enqueue", expectedQueueRevision: view.turnQueue.revision,
            request: { ...request, message: "yes", attachmentsLeftOut: true } }), { state: "updated" });
          return;
        }
        const file = pdf("corrected.pdf", 2);
        const staged = await service.stage({ conversationId, contentType: file.mediaType, name: file.name, read: file.bytes }, signal);
        assert.equal(staged.state, "staged");
        assert.deepEqual(service.changeTurn({ operation: "enqueue", expectedQueueRevision: view.turnQueue.revision,
          request: { ...request, message: "File this as Emergency Contact. Skip OnBase.", attachments: [staged.attachment.id] } }), { state: "updated" });
      },
      async afterReply({ service, conversationId }) {
        if (!correction) return;
        await vi.waitFor(async () => {
          const view = await service.conversation(conversationId);
          assert.equal(view?.turnQueue?.activeId, null);
          assert.deepEqual(view?.turnQueue?.items, []);
          const parts = view?.messages.at(-1)?.payload.parts;
          if (kind === "omitted") assert.deepEqual(parts, [{ kind: "text", runs: [{ kind: "plain", text: "Nothing was started." }] }]);
          else {
            assert.match(JSON.stringify(parts), /corrected\.pdf.*Reply yes to start this run/u);
            assert.doesNotMatch(JSON.stringify(parts), /original\.pdf/u);
          }
        });
      },
      check(observation) {
        assert.deepEqual(observation.chainLookups, [first]);
        assert.deepEqual(observation.chainStepStates, ["done", "done", correction ? "stopped" : "done"]);
        assert.equal(observation.proposalStarts, correction ? 1 : 2);
      },
    }],
  };
  assertScenarioBudget(scenario.name, scenario.budget, await runAssistantScenario(scenario));
});
