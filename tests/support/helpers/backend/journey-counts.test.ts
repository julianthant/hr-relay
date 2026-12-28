import assert from "node:assert/strict";
import { it } from "vitest";
import { createJourneyCounter } from "./journey-counts.js";

it("reports additive journey counts during Development integration waits and drains the remainder on acquisition", () => {
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const env = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Development", SUITE: "integration" };
  createJourneyCounter({ ...env, GITHUB_ACTIONS: undefined }, write)("requested");
  createJourneyCounter({ ...env, GITHUB_WORKFLOW: "Staging" }, write)("requested");
  createJourneyCounter({ ...env, SUITE: "unit" }, write)("requested");
  assert.equal(lines.length, 0);

  const count = createJourneyCounter(env, write);
  count("requested");
  for (let attempt = 0; attempt < 68; attempt++) count("busy");
  assert.deepEqual(lines, ["journey requested=1\n", "journey busy=1\n", "journey busy=64\n"]);
  count("acquired");
  count("session-started");
  count("session-ready");
  count("cleanup-started");
  count("cleanup-finished");
  assert.deepEqual(lines.slice(3), [
    "journey busy=3\n", "journey acquired=1\n", "journey session-started=1\n", "journey session-ready=1\n",
    "journey cleanup-started=1\n", "journey cleanup-finished=1\n",
  ]);
});
