import assert from "node:assert/strict";
import { it } from "vitest";
import { closeScenario } from "./close-scenario.js";

it("finishes closing the page before stopping the scenario server", async () => {
  const events: string[] = [];
  await closeScenario({
    async close() {
      await Promise.resolve();
      events.push("page closed");
    },
  }, { async close() { events.push("server stopped"); } });
  assert.deepEqual(events, ["page closed", "server stopped"]);
});

it("stops the server and reports a failed page close", async () => {
  const failure = new Error("Page close failed");
  let stopped = false;
  await assert.rejects(closeScenario({ async close() { throw failure; } },
    { async close() { stopped = true; } }), error => error === failure);
  assert.equal(stopped, true);
});
