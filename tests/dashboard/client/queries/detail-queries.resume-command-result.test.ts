import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createDashboardClient, DashboardClientError } from "../../../../src/dashboard/client/index.js";

const commandId = "738b193e-2d63-463c-9e7f-9f0691b65820";
const otherId = "838b193e-2d63-463c-9e7f-9f0691b65820";
const runId = "11111111-1111-4111-8111-111111111111";
const recorded = { state: "recorded", commandId, target: { runId, expectedVersion: 3 }, changes: [{ runId, before: 3, after: 4 }] };

function clientOver(body: unknown) {
  const calls: { url: string; method: string }[] = [];
  const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: (url, init) => {
    calls.push({ url, method: init?.method ?? "GET" });
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  } });
  return { client, calls };
}

describe("resume command readback", () => {
  it.each([recorded, { state: "unavailable" }])("returns the served $state evidence by GET alone", async body => {
    const h = clientOver(body);
    assert.deepEqual(await h.client.resumeCommandResult(commandId), body);
    assert.deepEqual(h.calls, [{ url: `http://bff.test/api/v1/run-commands/${commandId}/resume-result`, method: "GET" }]);
  });

  it.each([
    { name: "another command's record", body: { ...recorded, commandId: otherId } },
    { name: "a run recorded twice", body: { ...recorded, changes: [...recorded.changes, ...recorded.changes] } },
    { name: "a change that does not advance", body: { ...recorded, changes: [{ runId, before: 4, after: 4 }] } },
    { name: "a missing selected run", body: { ...recorded, changes: [{ runId: otherId, before: 3, after: 4 }] } },
    { name: "a selected run that starts at the wrong version", body: { ...recorded, changes: [{ runId, before: 4, after: 5 }] } },
  ])("refuses $name", async ({ body }) => {
    const h = clientOver(body);
    await assert.rejects(h.client.resumeCommandResult(commandId), (error: unknown) => {
      assert.ok(error instanceof DashboardClientError); assert.equal(error.kind, "schema"); return true;
    });
  });
});
