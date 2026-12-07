import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { deriveBulkChildCommandId } from "../../../../../src/backend/runs/commands/command-service.js";
import { createResumeCommandResultQuery } from "../../../../../src/backend/runs/queries/resume-command-result.js";
import { RUN_ID } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { OPERATOR_JSON_HEADERS, disposeHttpRouteHarness, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

const NOW = "2026-10-21T12:00:00.000Z";
const root = { family: "run", runId: RUN_ID } as const;
const child = { family: "run", runId: randomUUID() } as const;
const rootChange = { target: root, before: 1, after: 2 };
const childChange = { target: child, before: 1, after: 2 };
const resumeRequest = (commandId: string, expectedVersion: number) => ({ commandId, requestedAt: NOW, requestedBy: "local-operator",
  source: "dashboard", family: "run", type: "resume", target: { runId: RUN_ID, expectedVersion } }) as const;

async function readResume(h: Awaited<ReturnType<typeof harness>>, commandId: string) {
  const response = await h.app.request(`/api/v1/run-commands/${commandId}/resume-result`);
  assert.equal(response.status, 200, commandId);
  return await response.json() as unknown;
}

async function bulk(h: Awaited<ReturnType<typeof harness>>, type: "pause" | "resume") {
  const bulkCommandId = randomUUID();
  const expectedVersion = h.database.authority.runs.get(RUN_ID)?.version;
  assert.ok(expectedVersion !== undefined);
  const response = await h.app.request("http://localhost/api/v1/commands/bulk", { method: "POST", headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({ commandId: randomUUID(), bulkCommandId, family: "run", type, mode: "best-effort", targets: [{ runId: RUN_ID, expectedVersion }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return { bulkCommandId, childCommandId: deriveBulkChildCommandId(bulkCommandId, RUN_ID), expectedVersion };
}

it("answers unavailable for unknown, bulk-parent, native lifecycle and non-Resume IDs, and refuses a malformed ID", async () => {
  const h = await harness();
  h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
  const runtime = h.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const pause = await bulk(h, "pause");
  const admissionId = randomUUID();
  h.database.withAuthorityTransaction(repositories => { repositories.runs.holdAdmission({ commandId: admissionId, runtimeGeneration: runtime.generation, reason: "shutdown" }); });

  for (const commandId of [RUN_ID, pause.bulkCommandId, pause.childCommandId, admissionId]) {
    assert.deepEqual(await readResume(h, commandId), { state: "unavailable" });
  }
  const malformed = await h.app.request("/api/v1/run-commands/malformed/resume-result");
  assert.equal(malformed.status, 400);
});

it.each([
  { name: "a result naming another command", resultCommandId: randomUUID(), targets: [root],
    changes: [rootChange], error: /audit-names-another-command/u },
  { name: "a non-run version change", targets: [root],
    changes: [rootChange, { target: { family: "workflow-batch", batchId: randomUUID() }, before: 1, after: 2 }], error: /non-run-change/u },
  { name: "targets that differ from the changes", targets: [root],
    changes: [], error: /targets-differ-from-changes/u },
  { name: "a duplicate affected target replacing the child", targets: [root, root],
    changes: [rootChange, childChange], error: /targets-differ-from-changes/u },
  { name: "a duplicate version change replacing the child", targets: [root, child],
    changes: [rootChange, rootChange], error: /targets-differ-from-changes/u },
  { name: "a missing selected run", targets: [child],
    changes: [childChange], error: /invalid-record/u },
  { name: "a selected run that starts at the wrong version", targets: [root],
    changes: [{ ...rootChange, before: 2, after: 3 }], error: /invalid-record/u },
])("refuses contradictory Resume evidence: $name", async ({ resultCommandId, targets, changes, error }) => {
  const h = await harness();
  h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
  const commandId = randomUUID();
  const request = resumeRequest(commandId, 1);
  h.database.authority.commands.insert(request);
  h.database.authority.commandAudits.insert({ auditId: randomUUID(), request,
    result: { state: "applied", commandId: resultCommandId ?? commandId, affectedTargets: targets },
    completedAt: NOW, versionChanges: changes, affectedDependencyIds: [] });

  const response = await h.app.request(`/api/v1/run-commands/${commandId}/resume-result`);
  assert.equal(response.status, 500);
  assert.throws(() => createResumeCommandResultQuery(h.database)(commandId), error);
});
