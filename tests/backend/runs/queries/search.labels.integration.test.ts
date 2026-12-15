import assert from "node:assert/strict";
import { it } from "vitest";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../src/models/dashboard/projection.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { measuredSearchService } from "../../../support/helpers/backend/cross-date-search-harness.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

it("displays safe operator names for unavailable workflows without indexing them", async () => {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-09-21T12:00:00Z"));
  const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "search-display-name" }, { clock });
  try {
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const named = runRecordOf({ seed: 4121, displayName: "Intake packet" });
    const unnamed = runRecordOf({ seed: 4122 });
    database.authority.runs.enqueue(named);
    database.authority.runs.enqueue(unnamed);
    const protectedBase = runRecordOf({ seed: 4123, displayName: "Withheld operator name" });
    const protectedRun = RunRecordSchema.parse({ ...protectedBase, input: { ...protectedBase.input,
      parsed: { ...protectedBase.input.parsed, protectedBindings: [
        { kind: "test-data-local", inputPath: "emplId", name: "personLookupCanaryEid", sourceId: uuidOf(99) },
      ] } } });
    database.authority.runs.enqueue(protectedRun);
    const search = measuredSearchService(database, { clock, sourceIdentity: database.backup.getSourceDatabaseIdentity(),
      cursorSigningKey: new Uint8Array(32).fill(9), descriptors: { resolve: () => undefined } });
    const page = search.search({ q: "" });
    assert.equal(page.results.find(row => row.runId === named.envelope.runId)?.displayTitle, "Intake packet");
    assert.equal(page.results.find(row => row.runId === unnamed.envelope.runId)?.displayTitle, UNAVAILABLE_WORKFLOW_LABEL);
    assert.equal(page.results.find(row => row.runId === protectedRun.envelope.runId)?.displayTitle, UNAVAILABLE_WORKFLOW_LABEL);
    assert.ok(page.results.every(row => row.metadata.subject.state === "unavailable"));
    assert.equal(page.coverage.subjectUnavailable, 3);
    assert.equal(JSON.stringify(page).includes("Withheld operator name"), false);
    assert.equal(search.search({ q: "Intake packet" }).totalMatches, 0);
    assert.deepEqual(search.searchSelected({ q: "" }, page.snapshot.token), page);
  } finally { database.close(); await profile.close(); }
});
