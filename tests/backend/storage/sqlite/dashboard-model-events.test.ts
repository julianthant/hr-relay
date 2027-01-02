import assert from "node:assert/strict";
import { it } from "vitest";
import { dashboardModelEvents } from "../../../../src/backend/storage/sqlite/dashboard-model-events.js";
import type { ModelFrame } from "../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { refusalCauseOf } from "../../../../src/backend/storage/sqlite/read-model/refusal-cause.js";

it("hands stream listeners the same detached state and degraded cause that the read model records", () => {
  const events = dashboardModelEvents();
  const received: ModelFrame[] = [];
  const unsubscribe = events.onModelFrame(frame => { received.push(frame); });
  const restarted = new Error("synthetic model lane restart");
  const failure = new Error("synthetic model lane failure");
  events.detach("rebuilding", restarted);
  assert.equal(events.readModel.position().state, "rebuilding");
  events.detach("degraded", failure);
  assert.equal(events.readModel.position().state, "degraded");
  assert.deepEqual(received, [{ state: "rebuilding" }, { state: "degraded", cause: refusalCauseOf(failure) }]);
  unsubscribe();
  events.detach("degraded", failure);
  assert.equal(received.length, 2);
});
