import assert from "node:assert/strict";
import { SCENARIO_PERSON, type AssistantScenario } from "../../../support/helpers/assistant-scenario.js";
import { first, lookup, plan, reply, separation, session, states } from "./chain-steps.js";

export const chainExecutionScenarios: readonly AssistantScenario[] = [{
  name: "Two explicitly ordered workflows form one chain without a clarification",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: `Run Person Lookup for ${SCENARIO_PERSON.eid}, then dry run Separations for 4502.`,
    provider: [plan(session("[[E1.g1]]"), separation("4502"))],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "waiting-for-yes"]);
      assert.equal(observation.sessionStarts, 1);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}, {
  name: "Two identical read-only sessions run as distinct chain steps",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: `Pull the person record twice for ${SCENARIO_PERSON.eid}.`,
    provider: [plan(session("[[E1.g1]]"), session("[[E1.g1]]"))],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done"]);
      assert.equal(observation.sessionStarts, 2);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}, {
  name: "Retry resumes at the failed lookup and never restarts the completed step",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start a dry run for 4502, look up a person, then start a dry run for 4503.",
    provider: [plan(separation("4502"), lookup(first), separation("4503"))],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]);
      assert.equal(JSON.stringify(reply(observation)).match(/Reply yes/gu)?.length, 1);
    },
  }, {
    message: "yes",
    provider: [],
    failLookup: first,
    check(observation) {
      assert.deepEqual(states(observation), ["done", "failed", "skipped"]);
      assert.match(JSON.stringify(reply(observation)), /"kind":"text","runs":\[\{"kind":"plain","text":"Run details are unavailable\. Check the run in Logs\."/u);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry",
    provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done"]);
      assert.deepEqual(observation.chainLookups, [first, first]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
}, {
  name: "A result-dependent proposal names the person and takes its own yes",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start a dry run for 4502, then look up a person and start Person Lookup for the result.",
    provider: [plan(separation("4502"), lookup(first),
      { kind: "start", workflow: "person-lookup", entries: { peopleFrom: 2 }, dryRun: false })],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "pending"]);
      assert.doesNotMatch(JSON.stringify(reply(observation)), new RegExp(SCENARIO_PERSON.name, "u"));
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "waiting-for-yes"]);
      assert.match(JSON.stringify(reply(observation)), new RegExp(SCENARIO_PERSON.name, "u"));
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done"]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
}, {
  name: "A reached dependent save takes its own yes before a later all-skipped save",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  guard: { previous: [["4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" }]] },
  turns: [{
    message: "Look up a person, start Person Lookup for the result, then start Separations for 4502.",
    provider: [plan(lookup(first), { kind: "start", workflow: "person-lookup", entries: { peopleFrom: 1 }, dryRun: false }, separation("4502", false))],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "waiting-for-yes", "pending"]);
      assert.match(JSON.stringify(reply(observation)), new RegExp(SCENARIO_PERSON.name, "u"));
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done"]);
      assert.match(JSON.stringify(reply(observation)), /Every row was skipped/u);
      assert.equal(observation.proposalStarts, 1);
    },
  }],
}, {
  name: "Retry sent with a file that was left out repeats no earlier step",
  chain: true,
  budget: { largestRequest: 2800, total: 5600 },
  turns: [{
    message: "Start a dry run for 4502, look up a person, then start a dry run for 4503.",
    provider: [plan(separation("4502"), lookup(first), separation("4503"))],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]); },
  }, {
    message: "yes", provider: [], failLookup: first,
    check(observation) { assert.deepEqual(states(observation), ["done", "failed", "skipped"]); },
  }, {
    message: "Retry", attachmentsLeftOut: true, provider: ["What should I repeat?"],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "failed", "skipped"]);
      assert.deepEqual(observation.chainLookups, [first]);
      assert.equal(observation.proposalStarts, 1);
    },
  }],
}, {
  name: "Retry after an epoch changes asks again before an unstarted saving step",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start a dry run for 4502, look up a person, then start a dry run for 4503.",
    provider: [plan(separation("4502"), lookup(first), separation("4503"))],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]); },
  }, {
    message: "yes", provider: [], failLookup: first,
    check(observation) {
      assert.deepEqual(states(observation), ["done", "failed", "skipped"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry", provider: [], advanceEpoch: true,
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "waiting-for-yes"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done"]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
}, {
  name: "The first Retry re-proposes a cancelled dry run and keeps later steps stopped until yes",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start a dry run for 4502 and then look someone up.",
    provider: [plan(separation("4502"), lookup(first))],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending"]); },
  }, {
    message: "yes", provider: [], stopDryRun: true,
    check(observation) {
      assert.deepEqual(states(observation), ["failed", "skipped"]);
      assert.match(JSON.stringify(reply(observation)), /Stopped\./u);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "pending"]);
      assert.equal(observation.proposalStarts, 1);
      assert.deepEqual(observation.chainLookups, []);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done"]);
      assert.equal(observation.proposalStarts, 2);
      assert.deepEqual(observation.chainLookups, [first]);
    },
  }],
}, {
  name: "A step with an unknown result is never retried or bypassed",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start a dry run for 4502 and then look someone up.",
    provider: [plan(separation("4502"), lookup(first))],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending"]); },
  }, {
    message: "yes",
    provider: [],
    unknownStart: true,
    check(observation) {
      assert.deepEqual(states(observation), ["failed", "skipped"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry",
    provider: [],
    check(observation) {
      assert.match(JSON.stringify(reply(observation)), /outcome is unknown/u);
      assert.equal(observation.proposalStarts, 1);
      assert.deepEqual(observation.chainLookups, []);
    },
  }],
}, {
  name: "Six steps are refused in one sentence before any operation",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Run these six lookups in order.",
    provider: [plan(...Array.from({ length: 6 }, () => lookup(first)))],
    check(observation) {
      assert.deepEqual(reply(observation), [{ kind: "text", runs: [{ kind: "plain", text: "A chain can have at most five steps." }] }]);
      assert.deepEqual(observation.chainLookups, []);
      assert.equal(observation.proposalStarts + observation.sessionStarts, 0);
    },
  }],
}];
