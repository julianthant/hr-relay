import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";

const ID = "738b193e-2d63-463c-9e7f-9f0691b65820";
const OTHER = "838b193e-2d63-463c-9e7f-9f0691b65820";
const HASH = "a".repeat(64);
const target = { workflowId: "person-lookup", startPlanId: "5a000000-0000-4000-8000-000000000001", expectedVersion: 1 };
const requestFor = (commandId: string) => ({ commandId, requestedAt: "2026-08-03T17:10:00.000Z", requestedBy: "local-operator", source: "dashboard", family: "start", type: "start-run", target,
  payload: { descriptorFingerprint: HASH, configFingerprint: HASH, ingressSchemaHash: HASH, canonicalInputSchemaHash: HASH, inputFingerprint: HASH } });
const resultFor = (commandId: string) => ({ state: "applied", commandId, affectedTargets: [{ family: "start", ...target }] });

async function read(body: unknown) {
  const asked: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: async (url, init) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    return Response.json(body);
  } });
  const outcome = await client.startCommandResult(ID).then(value => ({ value }), (error: unknown) => ({ error }));
  assert.deepEqual(asked, [`GET http://bff.test/api/v1/start-commands/${ID}`]);
  return outcome;
}

it.each([{ state: "recorded", request: requestFor(ID), result: resultFor(ID) }, { state: "pending" }, { state: "unavailable" }])("reads a start that is $state with one GET", async body => {
  assert.deepEqual(await read(body), { value: body });
});

it.each([
  ["another command's record", requestFor(OTHER), resultFor(OTHER)],
  ["a result of another command", requestFor(ID), resultFor(OTHER)],
  ["a result that is still pending", requestFor(ID), { state: "pending", commandId: ID }],
])("refuses %s", async (_name, request, result) => {
  expect(await read({ state: "recorded", request, result })).toMatchObject({ error: { kind: "schema" } });
});
