import assert from "node:assert/strict";
import { it } from "vitest";
import { refuseInteractiveRequest } from "../../../scripts/seeds/interactive-requests.js";
import { BulkRunCommandRequestSchema, DashboardCommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";

import { createCopySamples, createInteractiveCommandRefusal, sampleWorkerId } from "../../../src/backend/app/composition/dashboard/copy-samples.js";
import { Hono } from "hono";
import { registerCommandsRoutes } from "../../../src/backend/transports/http/routes/commands.js";
import { operatorMutationIngressGuard } from "../../../src/backend/transports/http/routes/operator-mutation-ingress.js";
import { createSoloRequestIdentityCheckpoint, type RequestIdentityCheckpoint } from "../../../src/backend/transports/http/request-identity.js";
import { failureStatus } from "../../../src/backend/transports/http/routes/failure-status.js";
import { WireErrorSchema } from "../../../src/models/dashboard/primitives.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";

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

function sampleTarget(state: "idle" | "stopped") {
  const payload = { workflow: "onboarding", ordinal: 9001, state, startedAt: envelope.requestedAt, browsers: [] };
  const workerId = sampleWorkerId(payload);
  const [view] = createCopySamples({ stored: { runIds: [], sessions: [{ workerId, payload }] },
    realSlots: () => [], changed: () => assert.fail("unexpected sample mutation") }).views();
  return { workerId, workflowId: view.member.workflowId, lifetimeId: view.lifetimeId, expectedVersion: view.version };
}

const send = (path: string, body: unknown, method = "POST") => refuseInteractiveRequest(new Request(`http://127.0.0.1:4100${path}`,
  { method, headers: { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }));

const refuseTargets = createInteractiveCommandRefusal({ workflowId: "person-lookup",
  reader: { read: runId => ({ state: "absent", runId: RunIdSchema.parse(runId) }) }, withSnapshot: read => read() });
const sendWithTargets = async (path: string, body: unknown, method = "POST") => {
  const syntax = await send(path, body, method);
  if (syntax !== undefined) return syntax;
  const command = path.endsWith("/bulk") ? BulkRunCommandRequestSchema.parse(body) : DashboardCommandRequestSchema.parse(body);
  return refuseTargets(command);
};

it.each(["retry", "pause", "resume", "cancel", "bump", "delete", "rename"])("defers %s target observation until trusted ingress", async type => {
  const body = { ...run, type, ...(type === "rename" ? { payload: { displayName: "Lookup" } } : {}) };
  assert.equal(await send("/api/v1/commands", body), undefined);
  assert.equal(await send("/api/v1/commands/bulk", bulk), undefined);
});

it.each([
  ["a read", "/api/v1/environment", undefined, "GET"],
  ["a Person Lookup plan", "/api/v1/start-plans", plan, "POST"],
  ["a Person Lookup start", "/api/v1/commands", start("person-lookup"), "POST"],
  ["a notification", "/api/v1/commands", { ...envelope, family: "notification", type: "notification-read",
    target: { notificationId: commandId, actorId: "local-operator", expectedVersion: 1 } }, "POST"],
  ["a sample card stop", "/api/v1/commands", { ...envelope, family: "worker-browser", type: "stop-worker",
    target: sampleTarget("idle") }, "POST"],
  ["a sample card removal", "/api/v1/commands", { ...envelope, family: "worker-browser", type: "remove-worker",
    target: sampleTarget("stopped") }, "POST"],
  ["a Person Lookup worker count", "/api/v1/commands", pool("person-lookup"), "POST"],
])("admits %s", async (_title, path, body, method) => {
  assert.equal(await send(path, body, method), undefined);
});

it.each([
  ["a retry without current store authority", { ...run, type: "retry" }],
  ["a pause without current store authority", { ...run, type: "pause" }],
  ["a resume without current store authority", { ...run, type: "resume" }],
  ["a cancel without current store authority", { ...run, type: "cancel" }],
  ["a bump without current store authority", { ...run, type: "bump" }],
  ["a delete without current store authority", { ...run, type: "delete" }],
  ["a rename without current store authority", { ...run, type: "rename", payload: { displayName: "Lookup" } }],
  ["another workflow", start("separations")],
  ["another workflow's workers", pool("separations")],
  ["a roster choice", { ...run, type: "resolve-workbook-reference-row", target: { ...run.target, libraryId: "roster", typeId: "onboarding-roster",
    referenceDigest: digest, key: "synthetic@example.test", workbookVersion: 1, gateId: "roster" }, payload: { sheetId: "hires", rowId: "row-12" } }],
  ["a workbook row", { ...run, type: "resolve-workbook-row", target: { ...run.target, libraryId: "roster", operationId: "operation",
    receiptDigest: digest, workbookVersion: 1 }, payload: { sheetId: "hires", rowId: "row-12" } }],
  ["a gate answer", { ...envelope, family: "gate", type: "answer-identity-gate", target: { ...run.target, gateId: "roster" },
    payload: { decision: "rejected", gateRef: commandId } }],
  ["a failed read-back", { ...run, type: "fail-read-back", target: { ...run.target, writeIntentId: "44444444-4444-4444-8444-444444444444", intentGeneration: 1,
    writeAttemptId: "55555555-5555-4555-8555-555555555555", bindingProofDigest: digest }, payload: { occurrenceKeyDigest: digest } }],
])("answers a command for %s with a refusal that ran nothing", async (_title, body) => {
  const reply = await sendWithTargets("/api/v1/commands", body);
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
  ["a malformed run target", "/api/v1/commands", { ...run, type: "cancel", target: { runId, expectedVersion: 0 } }, "POST"],
  ["a malformed bulk target", "/api/v1/commands/bulk", { ...bulk, targets: [...bulk.targets, { runId: commandId, expectedVersion: 0 }] }, "POST"],
  ["a bulk cancellation without current store authority", "/api/v1/commands/bulk", bulk, "POST"],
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
  const reply = await sendWithTargets(path, body, method);
  assert.equal(reply?.status, 403);
  assert.deepEqual(await reply.json(), { state: "error", code: "SAMPLE_RUN_REFUSED", message: "Sample run: nothing runs.", retryable: false });
});

it.each(["/api/v1/commands", "/api/v1/commands/bulk"])("refuses untrusted ingress before target observation or acceptance at %s", async path => {
  const app = new Hono<{ Variables: { requestActorId: ReturnType<RequestIdentityCheckpoint["identify"]> } }>();
  const observations: string[] = [];
  const effects: string[] = [];
  const unused = () => {
    effects.push("unexpected acceptance");
    throw new Error("unexpected acceptance");
  };
  const identity = createSoloRequestIdentityCheckpoint({ id: "local-operator", label: "Operator" });
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  app.use("*", async (c, next) => {
    c.set("requestActorId", identity.identify(c.req.raw));
    return next();
  });
  app.use(path, operatorMutationIngressGuard);
  registerCommandsRoutes(app, { clock: manualClock(new Date(envelope.requestedAt)),
    commands: { execute: unused, submit: unused, executeBulk: unused, completeConsumed: unused, publish: unused, heldStart: unused },
    resolveWriteCommand: unused, commandJournal: { get: unused }, bulkCommandAcceptances: { withTransaction: unused },
    protectedCommandAcceptedAt: unused, resolveIdentityGateAnswer: unused, resolveGateArmAnswer: unused,
    refuseInteractiveCommand: createInteractiveCommandRefusal({ workflowId: "person-lookup", withSnapshot: read => read(),
      reader: { read: runId => {
        observations.push(runId);
        return { state: "absent", runId: RunIdSchema.parse(runId) };
      } } }),
  });
  const body = path.endsWith("/bulk") ? bulk : { ...run, type: "cancel" };
  for (const [headers, requestedBy, status, code] of [
    [{ host: "localhost", origin: "https://foreign.example", "content-type": "text/plain" }, "local-operator", 403, "OPERATOR_MUTATION_ORIGIN_REFUSED"],
    [{ host: "foreign.example", origin: "http://localhost", "content-type": "application/json" }, "local-operator", 403, "OPERATOR_MUTATION_ORIGIN_REFUSED"],
    [{ host: "localhost", origin: "http://localhost", "content-type": "text/plain" }, "local-operator", 415, "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED"],
    [{ host: "localhost", origin: "http://localhost", "content-type": "application/json" }, "other-operator", 403, "REQUEST_IDENTITY_REFUSED"],
  ] as const) {
    const request = new Request(`http://localhost${path}`, { method: "POST", headers, body: JSON.stringify({ ...body, requestedBy }) });
    assert.equal(await refuseInteractiveRequest(request), undefined);
    const response = await app.fetch(request);
    assert.equal(response.status, status);
    assert.equal(WireErrorSchema.parse(await response.json()).code, code);
    assert.deepEqual(observations, []);
    assert.deepEqual(effects, []);
  }
  const response = await app.request(`http://localhost${path}`, { method: "POST",
    headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, path.endsWith("/bulk") ? 403 : 200);
  assert.deepEqual(observations, [runId]);
  assert.deepEqual(effects, []);
});
