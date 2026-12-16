import { createProfileFixtureSet, type BoundProfileStorageFixture } from "../../../support/helpers/admission-fixture.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { runSettlementColumns } from "../../../../src/backend/storage/sqlite/run-settlement-row.js";
import { completionFromAuthorization } from "../../../../src/models/run/completion.js";
import { FailureTerminalAuthorizationRecordSchema } from "../../../../src/models/run/terminal-authorization.js";
import { createRunTerminalEvidenceResult, deriveTerminalFailureDigest } from "../../../../src/models/run/result.js";
import { canonicalInputSamples } from "../../../../src/models/workflow/canonical-input.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { DatabaseSync } from "node:sqlite";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { randomUUID } from "node:crypto";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { requireTrustRun } from "../../../../src/backend/runs/trust/run-reader.js";
import { join } from "node:path";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { EXIT_RUN_ID, EXIT_TRACE_ID, seedPersonLookupExitRun } from "../../../support/fixtures/receipt-run-fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";

export const profiles = createProfileFixtureSet();
export const heldProfiles: BoundProfileStorageFixture[] = [];
const databases: AuthorityDatabase[] = [];
const closeLogs: (() => void)[] = [];

export async function closeExplainFixtures() {
  for (const database of databases.splice(0)) database.close();
  for (const close of closeLogs.splice(0)) close();
  for (const profile of heldProfiles.splice(0)) await profile.close();
}

export async function seededWithRunEvent(): Promise<void> {
  const database = await seeded();
  createDebugEventWriter({ repository: database.authority.timelineEvents, clock: manualClock(new Date("2026-08-04T00:11:13.500Z")), build: "fixture" })
    .emit({ category: "http", phase: "failed", correlationId: "run-scoped" }, { kind: "run", runId: RunIdSchema.parse(EXIT_RUN_ID) }, WorkflowIdSchema.parse("person-lookup"));
  databases.splice(databases.indexOf(database), 1); database.close();
}

export async function seeded(seedRun = true): Promise<AuthorityDatabase> {
  const profile = await profiles.create(); heldProfiles.push(profile);
  const root = profile.stateRoot;
  const database = AuthorityDatabase.open(
    { path: join(root, "state.db"), busyTimeoutMs: 250, migrationOwner: "explain-test" },
    { clock: manualClock(new Date("2026-08-04T00:11:13.500Z")) },
  );
  testWorkerPorts(database, manualClock(new Date("2026-08-04T00:11:13.500Z")), { path: join(root, "state.db"), descriptor: personLookupDescriptor, poolIndex: 1 });
  databases.push(database);
  if (seedRun) seedPersonLookupExitRun(database);
  const logs = openLogDatabases(profile.path, root);
  closeLogs.push(logs.close);
  logs.reconcile();
  database.bindLogPublisher(mutation => logs.apply([mutation]));
  return database;
}

export async function failedRun(descriptor: AnyWorkflowDescriptor, kind: "child" | "root" = "child") {
  const database = await seeded();
  const source = requireTrustRun(createTrustRunReader(database), EXIT_RUN_ID);
  const profile = heldProfiles.at(-1); assert.ok(profile);
  const now = source.updatedAt;
  const runId = randomUUID();
  const traceId = `${descriptor.code}-001113-${runId.slice(0, 4)}`;
  const canonical = descriptor.canonicalInput.parse(canonicalInputSamples(descriptor.canonicalInput)[0]);
  const protectedBindings = (descriptor.protectedInputs ?? []).map(declaration => ({
    ...declaration, kind: "protected-store", valueId: randomUUID(),
  }));
  const failure = FailureRecordSchema.parse({ failureId: randomUUID(), fingerprint: "f".repeat(64),
    runId, traceId, attempt: 1, workflowId: descriptor.id,
    code: "RUN_INTERRUPTED_BY_CRASH", summary: "Synthetic run failure", transient: false, writeState: "not-attempted",
    causeChain: [{ code: "RUN_INTERRUPTED_BY_CRASH", summary: "Synthetic run failure", role: "primary", transient: false }],
    remediation: [{ kind: "operator-action", message: "Inspect run failure" }], occurredAt: now });
  const authorization = FailureTerminalAuthorizationRecordSchema.parse({ kind: "failed", runId, workflowId: descriptor.id, attempt: 1,
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    expectedVersion: 4, claim: { workerId: "fixture-child-worker", claimGeneration: 1 }, authorizedAt: now, failureId: failure.failureId });
  const terminal = RunRecordSchema.parse({ ...source,
    envelope: { ...source.envelope, runId, workflow: descriptor.id, itemId: randomUUID(), traceId,
      descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint, dryRun: true, enqueuedAt: now,
      ...(kind === "child" ? { parent: { runId: EXIT_RUN_ID, tracePrefix: EXIT_TRACE_ID, edgeId: "fixture-child" } } : {}) },
    input: { ...source.input, raw: canonical, parsed: { protectedBindings,
      schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value: canonical } },
    lifecycle: { state: "terminal", outcome: "failed", endedAt: now, failureId: failure.failureId, errorSummary: failure.summary },
    completion: completionFromAuthorization(authorization), claimGeneration: 1, version: 5, createdAt: now, updatedAt: now,
  });
  const result = createRunTerminalEvidenceResult(terminal, { kind: "failed-evidence", authorization,
    failureDigest: deriveTerminalFailureDigest(failure) });
  const raw = new DatabaseSync(join(profile.stateRoot, "state.db"));
  try {
    const runColumns = runRecordColumns(terminal);
    raw.prepare(`INSERT INTO runs (${Object.keys(runColumns).join(",")}) VALUES (${Object.keys(runColumns).map(() => "?").join(",")})`)
      .run(...Object.values(runColumns));
    raw.prepare("INSERT INTO run_failures (id, run_id, fingerprint, code, resolution_json, resolution_version, payload_json, created_at) VALUES (?, ?, ?, ?, '{\"status\":\"unresolved\",\"version\":1}', 1, ?, ?)")
      .run(failure.failureId, runId, failure.fingerprint, failure.code, canonicalJsonStringify(failure), now);
    const resultColumns = runSettlementColumns(terminal, result);
    raw.prepare(`INSERT INTO run_results (${Object.keys(resultColumns).join(",")}) VALUES (${Object.keys(resultColumns).map(() => "?").join(",")})`)
      .run(...Object.values(resultColumns));
  } finally { raw.close(); }
  assert.equal(requireTrustRun(createTrustRunReader(database), runId).envelope.parent?.runId, kind === "child" ? EXIT_RUN_ID : undefined);
  return { database, runId, failure, profile, terminal };
}

export async function failedSeparationWithSubject(field: Readonly<Record<string, string>>) {
  const { database, runId, profile, terminal } = await failedRun(separationsDescriptor, "root");
  const { envelope, claimGeneration, updatedAt } = terminal;
  const value = { emplId: "10000001", emplIdSource: "document-eid", candidateCount: 1, ...field };
  database.authority.runCheckpoints.insert({
    workflowId: envelope.workflow, itemId: envelope.itemId, nodeId: "subject",
    attempt: envelope.attempt, claimGeneration, runId,
    output: { schemaHash: "2041043789d888110f63de4ec16f72ea42b266ef37b225eb73e73a0bdcffc9d8", value },
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    implFingerprint: "c".repeat(64), writtenAt: updatedAt,
    provenance: Object.keys(value).map(path => ({ path, source: "derived", observedAt: updatedAt, originalObservedAt: updatedAt })),
  });
  return { database, runId, profile };
}
