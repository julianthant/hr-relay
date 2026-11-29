import assert from "node:assert/strict";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

type Observation = Parameters<AssistantScenario["turns"][number]["check"]>[0];
const filed = ["4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" }] as const;
const start = (entries: string[]) => ({ tool: "propose_workflow_start", args: { workflow: "separations", entries, dryRun: false } });
function parts({ envelope }: Observation) {
  assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
  return envelope.result.reply.parts;
}

// Round each observed GitHub Actions request budget up after adding 10%.
export const guardScenarios: readonly AssistantScenario[] = [{
  name: "A filed document is named and skipped before yes",
  budget: { largestRequest: 1440, total: 1440 },
  guard: { previous: [filed] },
  turns: [{
    message: "Start Separations for 4502 and 4503.",
    provider: [start(["4502", "4503"])],
    check(observation) {
      const bullets = parts(observation).find(part => part.kind === "bullets");
      assert.deepEqual(bullets?.items.map(row => row[0]?.kind === "value" ? row[0].value : ""), ["4503", "4502"]);
      assert.ok(bullets?.items[1]?.some(run => run.kind === "link" && run.label === "already filed 10/12" && run.target.kind === "run"));
      assert.match(JSON.stringify(parts(observation)), /Reply yes to file it/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) { assert.equal(observation.proposalStarts, 1); },
  }],
}, {
  name: "Include them anyway shows a fresh plan and needs its own yes",
  budget: { largestRequest: 1438, total: 1438 },
  guard: { previous: [filed] },
  turns: [{
    message: "Start Separations for 4502.",
    provider: [start(["4502"])],
    check(observation) {
      const reply = JSON.stringify(parts(observation));
      assert.match(reply, /Every row was skipped\./u);
      assert.doesNotMatch(reply, /Reply yes/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "Include them anyway",
    provider: [],
    check(observation) {
      const reply = JSON.stringify(parts(observation));
      assert.match(reply, /4502/u);
      assert.match(reply, /Reply yes/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) { assert.equal(observation.proposalStarts, 1); },
  }],
}, {
  name: "Failed preflight replaces yes and an immediate yes starts nothing",
  budget: { largestRequest: 1438, total: 1438 },
  guard: { failure: { code: "RUN_START_READINESS_BLOCKED", text: "Chromium executable is unavailable." } },
  turns: [{
    message: "Start Separations for 4502.",
    provider: [start(["4502"])],
    check(observation) {
      const reply = JSON.stringify(parts(observation));
      assert.match(reply, /Chromium executable is unavailable\./u);
      assert.match(reply, /4502/u);
      assert.doesNotMatch(reply, /Reply yes/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) {
      assert.match(JSON.stringify(parts(observation)), /There is no proposal to approve\./u);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}];
