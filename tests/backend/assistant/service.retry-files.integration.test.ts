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
      } }, "Ready for review."] : kind === "omitted" ? ["Noted."] : [],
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
        const staged = await service.stage({ conversationId, contentType: file.mediaType, name: file.name, read: () => file.bytes() }, signal);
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
          if (kind === "omitted") assert.deepEqual(parts, [{ kind: "text", runs: [{ kind: "plain", text: "Noted." }] }]);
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

type ScenarioTurn = AssistantScenario["turns"][number];
const queueCorrection: NonNullable<ScenarioTurn["duringRun"]> = async ({ service, conversationId, signal }) => {
  const view = await service.conversation(conversationId);
  assert.ok(view?.turnQueue?.activeId);
  const file = pdf("replacement.pdf", 3);
  const staged = await service.stage({ conversationId, contentType: file.mediaType, name: file.name, read: () => file.bytes() }, signal);
  assert.equal(staged.state, "staged");
  assert.deepEqual(service.changeTurn({ operation: "enqueue", expectedQueueRevision: view.turnQueue.revision,
    request: { conversationId, messageId: randomUUID(), expectedRevision: view.revision, message: "Here is the correction.", attachments: [staged.attachment.id] } }), { state: "updated" });
};

it.each(["first run", "step preflight", "single proposal preflight"])("leaves unclaimed PDFs alone after a correction during %s", async timing => {
  const chain = timing !== "single proposal preflight";
  const started = timing === "first run" ? 1 : 0;
  const scenario: AssistantScenario = {
    name: `Correction during ${timing}`, chain, pdfRoster: "saved", budget: { largestRequest: 4600, total: 12000 },
    turns: [{
      message: "File these as Emergency Contact. Skip OnBase.",
      uploads: started ? [pdf("first.pdf", 1), pdf("old.pdf", 2)] : [pdf("old.pdf", 2)],
      provider: chain ? [plan(started ? pdfBatch : contact)] : [{ tool: "propose_workflow_start", args: {
        workflow: contact.workflow, entries: contact.entries, dryRun: false,
      } }, "Ready for review."],
      check(observation) { assert.match(JSON.stringify(reply(observation)), /old\.pdf/u); },
    }, {
      message: "yes", provider: ["Noted."],
      ...(started ? { duringRun: queueCorrection } : { async duringPreflight(chat, call) {
        if (call === (chain ? 2 : 1)) await queueCorrection(chat);
      } }),
      async afterReply({ service, conversationId }) {
        await vi.waitFor(async () => {
          const view = await service.conversation(conversationId);
          assert.equal(view?.turnQueue?.activeId, null);
          assert.deepEqual(view?.turnQueue?.items, []);
          assert.match(JSON.stringify(view?.messages.at(-1)?.payload.parts), /Noted\./u);
        });
      },
      check(observation) {
        assert.equal(observation.proposalStarts, started);
        if (chain) assert.deepEqual(observation.chainStepStates, ["stopped"]);
        assert.match(JSON.stringify(reply(observation)), /Stopped because a newer message changes the files\./u);
        assert.equal(reply(observation).filter(part => part.kind === "session").length, started);
      },
    }],
  };
  assertScenarioBudget(scenario.name, scenario.budget, await runAssistantScenario(scenario));
});

it.each([1, 2])("uses the closed proposal choices for %i consecutive PDF corrections and waits for fresh approval", async count => {
  const start = (entry: string) => ({ tool: "propose_workflow_start", args: { workflow: contact.workflow, entries: [entry], dryRun: false } });
  const scenario: AssistantScenario = {
    name: "Corrected PDF with bare yes", pdfRoster: "saved", budget: { largestRequest: 3000, total: count === 1 ? 10000 : 15000 },
    turns: [{
      message: "File this as Emergency Contact. File to OnBase.", uploads: [pdf("old.pdf", 1)], provider: [start("[[A1.g1]]"), "Ready for review."],
      check(observation) { assert.match(JSON.stringify(reply(observation)), /old\.pdf/u); },
    }, {
      message: "Yes!", uploads: [pdf("new.pdf", 2)], provider: [start("[[A2.g1]]"), "Ready for review."],
      check(observation) {
        assert.equal(observation.proposalStarts, 0);
        assert.match(JSON.stringify(reply(observation)), /Nothing was started\..*new\.pdf.*File to OnBase.*Reply yes to start this run/u);
        assert.doesNotMatch(JSON.stringify(reply(observation)), /old\.pdf/u);
      },
    }, ...count === 1 ? [] : [{
      message: "yes", uploads: [pdf("final.pdf", 3)], provider: [start("[[A3.g1]]"), "Ready for review."],
      check(observation) {
        assert.equal(observation.proposalStarts, 0);
        assert.match(JSON.stringify(reply(observation)), /Nothing was started\..*final\.pdf.*File to OnBase.*Reply yes to start this run/u);
        assert.doesNotMatch(JSON.stringify(reply(observation)), /old\.pdf|new\.pdf/u);
      },
    } satisfies ScenarioTurn], {
      message: "yes", provider: [], check(observation) { assert.equal(observation.proposalStarts, 1); },
    }],
  };
  assertScenarioBudget(scenario.name, scenario.budget, await runAssistantScenario(scenario));
});
