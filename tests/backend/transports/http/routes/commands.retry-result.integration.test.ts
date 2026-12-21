import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { ActorIdSchema } from "../../../../../src/rules/identity/ids.js";
import { retryCommandResultFixture } from "../../../../support/fixtures/retry-command-result-fixture.js";
import { disposeHttpRouteHarness, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

function resultPath({ commandId, target }: ReturnType<typeof retryCommandResultFixture>["lookup"]) {
  return `/api/v1/run-commands/${commandId}/retry-result?runId=${target.runId}&expectedVersion=${target.expectedVersion}`;
}

it("serves the exact receipt with no-store and without POST admission headers", async () => {
  const { lookup, receipt } = retryCommandResultFixture();
  const actor = ActorIdSchema.parse("synthetic-current-actor");
  const read = vi.fn(() => receipt);
  const h = await harness({ requestIdentity: { identify: () => actor }, retryCommandResult: { hasCurrentSessionCredential: () => true, read } });
  const response = await h.app.request(resultPath(lookup));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), receipt);
  assert.deepEqual(read.mock.calls, [[{ ...lookup, actor }]]);
});

it.each([
  { name: "missing at ingress", states: [false], reads: 0, interrupted: false },
  { name: "lost before publication", states: [true, false], reads: 1, interrupted: false },
  { name: "lost during the snapshot", states: [true, false], reads: 1, interrupted: true },
])("serves uniform unavailability when active session authority is $name", async ({ states, reads, interrupted }) => {
  const { lookup, receipt } = retryCommandResultFixture();
  const results = [...states];
  const read = vi.fn(() => {
    if (interrupted) throw new Error("synthetic snapshot interruption");
    return receipt;
  });
  const h = await harness({ retryCommandResult: { hasCurrentSessionCredential: () => results.shift() === true, read } });
  const response = await h.app.request(resultPath(lookup));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { state: "unavailable" });
  assert.equal(read.mock.calls.length, reads);
  assert.deepEqual(results, []);
});

it("refuses extra, repeated or invalid query fields before reading authority", async () => {
  const { lookup, receipt } = retryCommandResultFixture();
  const read = vi.fn(() => receipt);
  const h = await harness({ retryCommandResult: { hasCurrentSessionCredential: () => true, read } });
  const path = resultPath(lookup);
  for (const invalid of [`${path}&expectedVersion=2`, `${path}&reason=fixture`, `${path}&payload=fixture`,
    `${path}&actor=local-operator`, path.replace(/expectedVersion=\d+$/u, "expectedVersion=0")]) {
    const response = await h.app.request(invalid);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { state: "unavailable" });
  }
  const malformed = await h.app.request(path.replace(lookup.commandId, "malformed"));
  assert.equal(malformed.status, 400);
  assert.equal(read.mock.calls.length, 0);
});
