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

it("serves an applied bulk member's own Resume changes", async () => {
  const h = await harness();
  h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
  await bulk(h, "pause");
  const resume = await bulk(h, "resume");

  assert.deepEqual(await readResume(h, resume.bulkCommandId), { state: "unavailable" });
  assert.deepEqual(await readResume(h, resume.childCommandId), { state: "recorded", commandId: resume.childCommandId,
    target: { runId: RUN_ID, expectedVersion: resume.expectedVersion },
    changes: [{ runId: RUN_ID, before: resume.expectedVersion, after: h.database.authority.runs.get(RUN_ID)?.version }] });
});

it.each([
  { name: "a result naming another command", result: () => ({ state: "applied", commandId: randomUUID(), affectedTargets: [{ family: "run", runId: RUN_ID }] }),
    changes: [{ target: { family: "run", runId: RUN_ID }, before: 1, after: 2 }], error: /audit-names-another-command/u },
  { name: "a non-run version change", result: (commandId: string) => ({ state: "applied", commandId, affectedTargets: [{ family: "run", runId: RUN_ID }] }),
    changes: [{ target: { family: "run", runId: RUN_ID }, before: 1, after: 2 }, { target: { family: "workflow-batch", batchId: randomUUID() }, before: 1, after: 2 }], error: /non-run-change/u },
  { name: "targets that differ from the changes", result: (commandId: string) => ({ state: "applied", commandId, affectedTargets: [{ family: "run", runId: RUN_ID }] }),
    changes: [], error: /targets-differ-from-changes/u },
])("refuses contradictory Resume evidence: $name", async ({ result, changes, error }) => {
  const h = await harness();
  h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
  const commandId = randomUUID();
  const request = resumeRequest(commandId, 1);
  h.database.authority.commands.insert(request);
  h.database.authority.commandAudits.insert({ auditId: randomUUID(), request, result: result(commandId), completedAt: NOW, versionChanges: changes, affectedDependencyIds: [] });

  assert.throws(() => createResumeCommandResultQuery(h.database)(commandId), error);
});
