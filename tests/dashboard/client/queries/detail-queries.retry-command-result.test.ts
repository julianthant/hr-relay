import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createDashboardClient, DashboardClientError } from "../../../../src/dashboard/client/index.js";

const commandId = "738b193e-2d63-463c-9e7f-9f0691b65820";
const runId = "11111111-1111-4111-8111-111111111111";
const successorRunId = "22222222-2222-4222-8222-222222222222";
const target = { runId, expectedVersion: 3 };
const recorded = { state: "recorded", commandId, target, successorRunId };
const unavailable = { state: "unavailable" };

function clientOver(body: unknown) {
  const calls: { url: string; method: string; cache: RequestCache | undefined; body: BodyInit | null | undefined }[] = [];
  const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", cache: init?.cache, body: init?.body });
    return Promise.resolve(Response.json(body));
  } });
  return { client, calls };
}

describe("retry command readback", () => {
  it("returns the exact recorded successor via an uncached GET", async () => {
    const { client, calls } = clientOver(recorded);
    assert.deepEqual(await client.retryCommandResult(commandId, target), recorded);
    assert.deepEqual(calls, [{
      url: `http://bff.test/api/v1/run-commands/${commandId}/retry-result?runId=${runId}&expectedVersion=3`,
      method: "GET", cache: "no-store", body: undefined,
    }]);
  });

  it("encodes the command path and source query and returns unavailable evidence", async () => {
    const { client, calls } = clientOver(unavailable);
    assert.deepEqual(await client.retryCommandResult("command/#?", { runId: "run/+ &?", expectedVersion: 3 }), unavailable);
    assert.deepEqual(calls, [{
      url: "http://bff.test/api/v1/run-commands/command%2F%23%3F/retry-result?runId=run%2F%2B+%26%3F&expectedVersion=3",
      method: "GET", cache: "no-store", body: undefined,
    }]);
  });

  it.each([
    { name: "another command", body: { ...recorded, commandId: successorRunId } },
    { name: "another source run", body: { ...recorded, target: { ...target, runId: commandId } } },
    { name: "another source version", body: { ...recorded, target: { ...target, expectedVersion: 4 } } },
  ])("refuses recorded evidence for $name", async ({ body }) => {
    const { client } = clientOver(body);
    await assert.rejects(client.retryCommandResult(commandId, target), (error: unknown) => {
      assert.ok(error instanceof DashboardClientError);
      assert.equal(error.kind, "schema");
      assert.equal(error.code, "RETRY_COMMAND_IDENTITY_MISMATCH");
      return true;
    });
  });

  it.each([
    { name: "an extra field on recorded evidence", body: { ...recorded, extra: true } },
    { name: "an extra field on the target", body: { ...recorded, target: { ...target, extra: true } } },
    { name: "a successor on unavailable evidence", body: { ...unavailable, successorRunId } },
    { name: "the source as its own successor", body: { ...recorded, successorRunId: runId } },
  ])("rejects $name as invalid wire evidence", async ({ body }) => {
    const { client } = clientOver(body);
    await assert.rejects(client.retryCommandResult(commandId, target), (error: unknown) => {
      assert.ok(error instanceof DashboardClientError);
      assert.equal(error.kind, "schema");
      assert.notEqual(error.code, "RETRY_COMMAND_IDENTITY_MISMATCH");
      return true;
    });
  });

  it("forwards cancellation to the Retry result GET", async () => {
    const controller = new AbortController();
    let calls = 0;
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: (url, init) => {
      calls += 1;
      assert.equal(calls, 1);
      assert.equal(url, `http://bff.test/api/v1/run-commands/${commandId}/retry-result?runId=${runId}&expectedVersion=3`);
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(init?.signal, controller.signal);
      const response = Promise.withResolvers<Response>();
      controller.signal.addEventListener("abort", () => response.reject(controller.signal.reason), { once: true });
      return response.promise;
    } });
    const reason = new Error("cancelled retry read");
    const rejection = assert.rejects(client.retryCommandResult(commandId, target, controller.signal), (error: unknown) => {
      assert.ok(error instanceof DashboardClientError);
      assert.equal(error.cause, reason);
      return true;
    });
    controller.abort(reason);
    await rejection;
    assert.equal(calls, 1);
  });
});

it("aborts a stalled Rerun values GET at 10 seconds with a retryable read failure", async () => {
  vi.useFakeTimers();
  try {
    let fetchSignal: AbortSignal | null | undefined;
    let calls = 0;
    const response = Promise.withResolvers<Response>();
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: (_url, init) => {
      calls += 1;
      fetchSignal = init?.signal;
      return response.promise;
    } });
    const failure = client.rerunValues(target).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(9_999);
    assert.equal(fetchSignal?.aborted, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(fetchSignal?.aborted, true);
    const error = await failure;
    assert.ok(error instanceof DashboardClientError);
    assert.equal(error.kind, "network");
    assert.equal(error.code, "RERUN_SOURCE_READ_FAILED");
    assert.equal(error.retryable, true);
    assert.equal(calls, 1);
  } finally {
    vi.useRealTimers();
  }
});
