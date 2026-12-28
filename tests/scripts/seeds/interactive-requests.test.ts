import assert from "node:assert/strict";
import { it } from "vitest";
import { refuseInteractiveRequest } from "../../../scripts/seeds/interactive-requests.js";
import { CommandResultSchema } from "../../../src/rules/commands/commands.js";

const commandId = "11111111-1111-4111-8111-111111111111", runId = "22222222-2222-4222-8222-222222222222";
const digest = "a".repeat(64);
const envelope = { commandId, requestedAt: "2026-11-10T12:00:00.000Z", requestedBy: "local-operator", source: "dashboard" };
const run = { ...envelope, family: "run", target: { runId, expectedVersion: 1 } };
const bulk = { ...envelope, family: "run", type: "cancel", bulkCommandId: commandId, targets: [{ runId, expectedVersion: 1 }], mode: "best-effort" };
const start = (workflowId: string) => ({ ...envelope, family: "start", type: "start-run",
  target: { workflowId, startPlanId: "33333333-3333-4333-8333-333333333333", expectedVersion: 1 },
  payload: { descriptorFingerprint: digest, configFingerprint: digest, ingressSchemaHash: digest, canonicalInputSchemaHash: digest, inputFingerprint: digest } });
const plan = { workflowId: "person-lookup", submissions: [{ query: "10000001" }], dryRun: false };
const pool = (workflowId: string) => ({ ...envelope, family: "worker-browser", type: "plan-worker-count",
  target: { workflowId, expectedVersion: 0 }, payload: { desiredWorkers: 1 } });

const send = (path: string, body: unknown, method = "POST") => refuseInteractiveRequest(new Request(`http://127.0.0.1:4100${path}`,
  { method, headers: { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }));

it.each([
  ["a read", "/api/v1/environment", undefined, "GET"],
  ["a Person Lookup plan", "/api/v1/start-plans", plan, "POST"],
  ["a Person Lookup start", "/api/v1/commands", start("person-lookup"), "POST"],
  ["a cancellation", "/api/v1/commands", { ...run, type: "cancel" }, "POST"],
  ["a pause", "/api/v1/commands", { ...run, type: "pause" }, "POST"],
  ["a resume", "/api/v1/commands", { ...run, type: "resume" }, "POST"],
  ["a bulk cancellation", "/api/v1/commands/bulk", bulk, "POST"],
  ["a Person Lookup worker count", "/api/v1/commands", pool("person-lookup"), "POST"],
])("admits %s", async (_title, path, body, method) => {
  assert.equal(await send(path, body, method), undefined);
});

it.each([
  ["another workflow", start("separations")],
  ["another workflow's workers", pool("separations")],
  ["a failed read-back", { ...run, type: "fail-read-back", target: { ...run.target, writeIntentId: "44444444-4444-4444-8444-444444444444", intentGeneration: 1,
    writeAttemptId: "55555555-5555-4555-8555-555555555555", bindingProofDigest: digest }, payload: { occurrenceKeyDigest: digest } }],
])("answers a command for %s with a refusal that ran nothing", async (_title, body) => {
  const reply = await send("/api/v1/commands", body);
  const result = CommandResultSchema.parse(await reply?.json());
  assert.equal(result.state, "rejected");
  assert.equal(result.commandId, commandId);
});

it.each([
  ["a plan for another workflow", "/api/v1/start-plans", { ...plan, workflowId: "separations" }, "POST"],
  ["a private test subject", "/api/v1/start-plans", { ...plan, testSubject: "primary" }, "POST"],
  ["a workbook reference", "/api/v1/start-plans", { ...plan, workbookReferences: [{}] }, "POST"],
  ["a plan that is not JSON", "/api/v1/start-plans", "{", "POST"],
  ["an unknown command", "/api/v1/commands", { ...envelope, family: "shell", type: "open" }, "POST"],
  ["a single cancellation sent as a bulk request", "/api/v1/commands/bulk", { ...run, type: "cancel" }, "POST"],
  ["a bulk request without runs", "/api/v1/commands/bulk", { ...bulk, targets: [] }, "POST"],
  ["a bulk deletion", "/api/v1/commands/bulk", { ...bulk, type: "delete" }, "POST"],
  ["a bulk request with an unknown field", "/api/v1/commands/bulk", { ...bulk, workflowId: "separations" }, "POST"],
  ["a duplicate-slash command path", "/api/v1//commands", { ...run, type: "cancel" }, "POST"],
  ["an encoded command path", "/api/v1/%63ommands", start("separations"), "POST"],
  ["a file picker", "/api/v1/settings/path-picker", {}, "POST"],
  ["a ChatGPT login", "/api/v1/settings/chatgpt-account/sign-in", {}, "POST"],
  ["a Duo setup", "/api/v1/profile/duo/reenrol/begin", {}, "POST"],
  ["an account deletion", "/api/v1/profile/delete-account", {}, "POST"],
  ["an Assistant turn", "/api/v1/assistant/respond", {}, "POST"],
  ["a file upload", "/api/v1/ocr/files", {}, "POST"],
  ["another method", "/api/v1/commands", { ...run, type: "cancel" }, "PUT"],
])("refuses %s", async (_title, path, body, method) => {
  const reply = await send(path, body, method);
  assert.equal(reply?.status, 403);
  assert.deepEqual(await reply.json(), { state: "error", code: "SAMPLE_RUN_REFUSED", message: "Sample run: nothing runs.", retryable: false });
});
