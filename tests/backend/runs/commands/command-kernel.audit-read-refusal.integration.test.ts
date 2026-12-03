import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, it } from "vitest";
import { createIntakeCommandResultQuery } from "../../../../src/backend/runs/queries/intake-command-result.js";
import { createWorkerCommandResultQuery } from "../../../../src/backend/runs/queries/worker-command-result.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { authenticateStartPlanRun } from "../../../../src/backend/storage/sqlite/delegation-root-authority.js";
import { CommandAuditRecordSchema, CommandRequestSchema, type CommandAuditRecord } from "../../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

const onboarding = createOnboardingRunWorld();
const ocr = createOcrReviewWorld();
afterEach(onboarding.cleanup);
afterEach(ocr.cleanup);
afterAll(onboarding.close);

function changeStoredAudit(database: AuthorityDatabase, path: string, commandId: string,
  change: (audit: CommandAuditRecord) => unknown): void {
  const audit = database.authority.commandAudits.findByCommand(commandId);
  assert.ok(audit);
  const changed = CommandAuditRecordSchema.parse(change(audit));
  assert.notDeepEqual(changed, audit);
  // The normal writer forbids inconsistent evidence. Corrupt only the disposable fixture.
  const raw = new DatabaseSync(path);
  try {
    raw.exec("DROP TRIGGER command_audits_immutable");
    const update = raw.prepare("UPDATE command_audits SET payload_json = ? WHERE id = ?")
      .run(canonicalJsonStringify(changed), audit.auditId);
    assert.equal(update.changes, 1);
  } finally {
    raw.close();
  }
  assert.deepEqual(database.authority.commandAudits.findByCommand(commandId), changed);
}

function foreignResult(audit: CommandAuditRecord) {
  return { ...audit, result: { ...audit.result, commandId: randomUUID() } };
}

it.each(["intake", "worker-browser"] as const)("refuses a %s receipt whose audit request names another actor", async family => {
  const f = await foundationFixture();
  try {
    const commandId = randomUUID(), intakeSessionId = randomUUID(), now = f.clock.now().toISOString();
    const request = CommandRequestSchema.parse({ commandId, family, requestedAt: now, requestedBy: "local-operator", source: "dashboard",
      ...(family === "intake"
        ? { type: "validate-intake", target: { intakeSessionId, expectedVersion: 1 } }
        : { type: "retry-worker", target: { workerId: "person-lookup-1", lifetimeId: null, expectedVersion: 1, workflowId: "person-lookup" } }),
    });
    f.db.authority.commands.insert(request);
    const result = { state: "rejected", commandId, code: "invalid-state", message: "Fixture refusal" };
    f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: now, versionChanges: [], affectedDependencyIds: [] });
    const intake = createIntakeCommandResultQuery(f.db);
    const worker = createWorkerCommandResultQuery(f.db, { resolve: id => id === "person-lookup" ? true : undefined });
    const read = () => family === "intake" ? intake(intakeSessionId, commandId) : worker(commandId);
    assert.deepEqual(read(), { state: "recorded", request, result });

    changeStoredAudit(f.db, f.path, commandId, audit => ({ ...audit, request: { ...audit.request, requestedBy: "other-actor" } }));
    const owner = family === "intake" ? "intake" : "worker";
    assert.throws(read, { message: `${owner}-command-result-request-mismatch` });
  } finally {
    await f.dispose();
  }
});

it("refuses delegation start authority whose stored audit result names another command", async () => {
  const f = await onboarding.fixture("unique", { dryRun: true });
  const run = f.start();
  const read = () => f.database.withAuthorityReadSnapshot(() => authenticateStartPlanRun(f.database.authority, run));
  const valid = read();
  assert.equal(valid.audit.result.commandId, valid.command.commandId);

  changeStoredAudit(f.database, f.profilePath, valid.command.commandId, foreignResult);
  assert.throws(read, { message: "delegation-root-command-authority-unavailable" });
});

it("refuses an OCR command receipt whose stored audit result names another command", async () => {
  const f = await ocr.fixture({ record: true });
  const command = f.command("correct-ocr-record", 1);
  assert.equal(f.canonical.kernel.execute(command).state, "applied");
  const read = () => f.sources.commandResult(f.run.envelope.runId, command.commandId);
  const valid = read();
  assert.ok(valid.state === "recorded");
  assert.equal(valid.result.commandId, command.commandId);

  changeStoredAudit(f.database, f.path, command.commandId, foreignResult);
  assert.throws(read, { message: "OCR_REVIEW_REFUSED" });
});

it("refuses a workbook row choice whose stored audit result names another command", async () => {
  const f = await onboarding.fixture("duplicate", { dryRun: true });
  const parked = f.park(f.start());
  const command = f.choice(parked);
  assert.equal(f.kernel.execute(command).state, "applied");
  const read = () => f.database.withAuthorityReadSnapshot(() => f.section(parked));
  const valid = read().referenceChoices?.[0]?.resolution;
  assert.ok(valid?.state === "resolved");
  assert.equal(valid.selected.rowId, "people-person");

  changeStoredAudit(f.database, f.profilePath, command.commandId, foreignResult);
  assert.throws(read, { code: "WORKBOOK_STORAGE_CORRUPT" });
});
