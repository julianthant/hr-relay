import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { buildRunWorkbookSection } from "../../../../src/backend/runs/workbooks.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";

type World = Readonly<{ database: AuthorityDatabase; kernel: Pick<CommandKernel, "execute">; clock: Clock }>;
const OTHER_FINGERPRINT = FingerprintSchema.parse("f".repeat(64));

function mismatchedRuns(run: RunRecord): readonly Readonly<{ name: string; run: RunRecord }>[] {
  const { parsed } = run.input;
  assert.ok(parsed.value !== null && typeof parsed.value === "object" && !Array.isArray(parsed.value));
  return [
    { name: "schema hash", run: { ...run, input: { ...run.input, parsed: { ...parsed, schemaHash: OTHER_FINGERPRINT } } } },
    { name: "input value", run: { ...run, input: { ...run.input, parsed: { ...parsed, value: { ...parsed.value, retiredField: "Synthetic" } } } } },
  ];
}

function executeAgainst({ database, kernel }: World, run: RunRecord, command: unknown) {
  const transaction = database.withAuthorityTransaction.bind(database);
  database.withAuthorityTransaction = work => transaction(repositories => work({ ...repositories, runs: { ...repositories.runs,
    get: id => id === run.envelope.runId ? run : repositories.runs.get(id) } }));
  try {
    return kernel.execute(command);
  } finally {
    database.withAuthorityTransaction = transaction;
  }
}

export function assertMismatchedRunRefusesRowChoices(world: World, descriptor: AnyWorkflowDescriptor, parked: RunRecord): void {
  const { authority } = world.database, { runId } = parked.envelope;
  const states = (run: RunRecord, registered = descriptor) =>
    buildRunWorkbookSection(authority, run, undefined, registered).referenceChoices?.map(({ resolution }) => resolution.state === "unavailable" ? resolution.code : resolution.state);
  const choice = buildRunWorkbookSection(authority, parked, undefined, descriptor).referenceChoices?.[0]?.resolution;
  assert.ok(choice?.state === "available");
  const candidate = choice.candidates.at(-1);
  assert.ok(candidate);
  const gates = authority.gateResults.listByRun(runId);
  const refuse = (run: RunRecord, name: string) => {
    const refused = executeAgainst(world, run, { commandId: randomUUID(), family: "run", type: "resolve-workbook-reference-row", source: "run-detail",
      requestedBy: "local-operator", requestedAt: world.clock.now().toISOString(), target: choice.target, payload: { sheetId: candidate.sheetId, rowId: candidate.rowId,
        ...(candidate.referenceDigest === undefined || candidate.workbookVersion === undefined ? {}
          : { referenceDigest: candidate.referenceDigest, workbookVersion: candidate.workbookVersion }) } });
    assert.ok(refused.state === "rejected" && refused.code === "schema-mismatch", `${name}: ${JSON.stringify(refused)}`);
    assert.equal(refused.message, ERROR_CATALOG.WORKBOOK_RUN_OUTDATED.text, name);
  };

  for (const { name, run } of mismatchedRuns(parked)) {
    assert.deepEqual(states(run), ["WORKBOOK_RUN_OUTDATED", "WORKBOOK_RUN_OUTDATED"], name);
    refuse(run, name);
  }
  assert.deepEqual(states(parked, { ...descriptor, contractFingerprint: OTHER_FINGERPRINT }), ["WORKBOOK_RUN_OUTDATED", "WORKBOOK_RUN_OUTDATED"]);
  refuse({ ...parked, envelope: { ...parked.envelope, contractFingerprint: OTHER_FINGERPRINT } }, "contract fingerprint");

  assert.deepEqual(states(parked), ["available", "available"]);
  assert.deepEqual(authority.gateResults.listByRun(runId), gates);
  assert.deepEqual(authority.runs.get(runId), parked);
}
