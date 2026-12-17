import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../run-integration-world.js";
import { type AuthorityTableName } from "../../../../src/models/config/authority.js";
import { admitFixtureSlot } from "../../fixtures/run-lifecycle-fixtures.js";
import { releaseSeededWriteOwners } from "../timeline-write-fixture.js";
import { rmSync } from "node:fs";
import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { ReadActiveStatus } from "../../../../src/models/workflows/person-lookup/read-active-status.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { PersonLookupCanonicalInput } from "../../../../src/workflows/person-lookup/workflow.js";
import { CONFIG_SNAPSHOT, DELEGATION_MANIFEST, DEPENDENCY_RECORD, HASH_B, ATOMIC_WRITE_COMMIT as HISTORICAL_ATOMIC_WRITE_COMMIT, LATER, NOW, UUID_6 } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { currentAtomicWriteFixture } from "../timeline-write-fixture.js";

import { accountingRecords } from "./authority-accounting-records.js";
export { authorityMutationCases } from "./authority-accounting-mutations.js";

export type MutationCase = Readonly<{
    table: Exclude<AuthorityTableName, "database_states" | "database_upgrades">;
    prepare?: (database: AuthorityDatabase) => void;
    mutate: (database: AuthorityDatabase) => void | Promise<void>;
    cleanup?: (database: AuthorityDatabase) => void;
  }>;


function claimedWorkerId(run: ReturnType<typeof prepareRunning>): string {
  if (run.lifecycle.state !== "claimed" && run.lifecycle.state !== "validating" && run.lifecycle.state !== "running") {
    throw new Error("fixture-run-not-held");
  }
  return run.lifecycle.workerId;
}

function prepareWorkerSlot(databasePaths: WeakMap<AuthorityDatabase, string>, database: AuthorityDatabase) {
  if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const path = databasePaths.get(database);
  if (path === undefined) throw new Error("fixture-authority-path-missing");
  const slot = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, WORKFLOW_ID, 1, NOW));
  return slot;
}

function prepareRunning(databasePaths: WeakMap<AuthorityDatabase, string>, database: AuthorityDatabase) {
  const slot = prepareWorkerSlot(databasePaths, database);
  database.authority.runs.enqueue({
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
      descriptorVersion: personLookupDescriptor.version,
    },
    input: {
      ...QUEUED_RUN.input,
      parsed: {
        schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        value: { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false },
        protectedBindings: [],
      },
    },
  });
  const claimed = database.authority.runs.claimNext({ workflow: WORKFLOW_ID, workerId: slot.workerId, now: NOW });
  if (claimed.state !== "claimed") throw new Error("generation fixture did not claim a run");
  const validating = database.authority.runs.transition({
    runId: RUN_ID,
    expectedVersion: claimed.run.version,
    claim: { workerId: slot.workerId, claimGeneration: 1 },
    lifecycle: { state: "validating", workerId: slot.workerId, claimedAt: NOW, heartbeatAt: NOW },
    now: NOW,
  });
  if (validating.state !== "applied") throw new Error("generation fixture did not validate");
  const running = database.authority.runs.transition({
    runId: RUN_ID,
    expectedVersion: validating.run.version,
    claim: { workerId: slot.workerId, claimGeneration: 1 },
    lifecycle: { state: "running", workerId: slot.workerId, claimedAt: NOW, heartbeatAt: NOW },
    now: NOW,
  });
  if (running.state !== "applied") throw new Error("generation fixture did not run");
  return running.run;
}

function prepareDelegationOwners(database: AuthorityDatabase): void {
  database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
    runId: DELEGATION_MANIFEST.parentRunId, itemId: UUID_6, traceId: "pl-120000-0003", shape: "operation" } });
  database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
    runId: DEPENDENCY_RECORD.childRunId, itemId: DEPENDENCY_RECORD.childItemId, traceId: "pl-120000-0004",
    parent: { runId: DELEGATION_MANIFEST.parentRunId, edgeId: DELEGATION_MANIFEST.edgeId, tracePrefix: "pl-120000-0003" } } });
}

function terminalFailureRequest(FAILURE_RECORD: ReturnType<typeof accountingRecords>["FAILURE_RECORD"], run: ReturnType<typeof prepareRunning>) {
  return {
    failure: FAILURE_RECORD,
    authorization: {
      kind: "failed" as const,
      runId: run.envelope.runId,
      workflowId: run.envelope.workflow,
      attempt: run.envelope.attempt,
      descriptorVersion: run.envelope.descriptorVersion,
      contractFingerprint: run.envelope.contractFingerprint,
      expectedVersion: run.version,
      claim: { workerId: claimedWorkerId(run), claimGeneration: 1 },
      authorizedAt: LATER,
      failureId: FAILURE_RECORD.failureId,
    },
  };
}

function successCheckpoint(database: AuthorityDatabase, run: ReturnType<typeof prepareRunning>) {
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId,
    nodeId: "active-status",
    attempt: run.envelope.attempt,
    claimGeneration: run.claimGeneration,
    runId: run.envelope.runId,
    output: {
      schemaHash: deriveSchemaHash(ReadActiveStatus.output, "output"),
      value: PERSON_LOOKUP_ACTIVE,
    },
    descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: run.envelope.contractFingerprint,
    implFingerprint: HASH_B,
    provenance: [{ path: "state", source: "derived", observedAt: NOW, originalObservedAt: NOW }],
    writtenAt: NOW,
  });
  if (database.authority.runCheckpoints.get({
    workflowId: checkpoint.workflowId,
    itemId: checkpoint.itemId,
    nodeId: checkpoint.nodeId,
    attempt: checkpoint.attempt,
    claimGeneration: checkpoint.claimGeneration,
  }) === undefined) {
    database.authority.runCheckpoints.insert(checkpoint);
  }
  return checkpoint;
}

function terminalSuccessRequest(CLOCK: ReturnType<typeof manualClock>, database: AuthorityDatabase, run: ReturnType<typeof prepareRunning>) {
  const checkpoint = successCheckpoint(database, run);
  const identityEvidence = personLookupTerminalIdentityEvidence(run);
  for (const entry of identityEvidence) {
    if (entry.state === "resolved") database.authority.runCheckpoints.insert(entry.checkpoint);
  }
  const built = buildRunResult(personLookupDescriptor, run, [
    ...identityEvidence,
    { state: "resolved", nodeId: "active-status", checkpoint },
    { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
  ], { clock: CLOCK });
  return {
    request: {
      result: built.record,
      authorization: {
        kind: "done" as const,
        runId: built.record.runId,
        workflowId: built.record.workflowId,
        attempt: built.record.attempt,
        descriptorVersion: built.record.descriptorVersion,
        contractFingerprint: built.record.contractFingerprint,
        expectedVersion: run.version,
        claim: { workerId: claimedWorkerId(run), claimGeneration: 1 },
        authorizedAt: LATER,
        resultDigest: built.record.resultDigest,
      },
    },
    factoryAuthorization: built.authorization,
  };
}

export function createAuthorityAccountingTestWorld() {
  const ATOMIC_WRITE_COMMIT = currentAtomicWriteFixture(HISTORICAL_ATOMIC_WRITE_COMMIT);

  const roots: string[] = [];

  const openDatabases: AuthorityDatabase[] = [];

  const databasePaths = new WeakMap<AuthorityDatabase, string>();

  const CLOCK = manualClock(new Date(NOW));
  const records = accountingRecords();
  async function databasePath(_name = "authority.sqlite"): Promise<string> {
    const profile = await createBoundProfileFixture();
    roots.push(profile.workspace);
    return profile.path;
  }

  async function openDatabase(path: string | undefined = undefined, busyTimeoutMs = 250): Promise<AuthorityDatabase> {
    path ??= await databasePath();
    const database = AuthorityDatabase.open({ path, busyTimeoutMs, migrationOwner: "unit-test" }, { clock: CLOCK });
    openDatabases.push(database);
    databasePaths.set(database, path);
    return database;
  }

  const running = prepareRunning.bind(undefined, databasePaths);
  const failure = terminalFailureRequest.bind(undefined, records.FAILURE_RECORD);
  function terminalizeForTrust(database: AuthorityDatabase): void {
    const run = running(database);
    database.runLifecycle.terminalizeFailure(personLookupDescriptor, failure(run));
  }
  function cleanup(): void {
    for (const database of openDatabases.splice(0)) {
      try {
        releaseSeededWriteOwners(database, CLOCK.now().toISOString());
        database.close();
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("database is not open")) throw error;
      }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
  return { ATOMIC_WRITE_COMMIT, roots, openDatabases, cleanup, databasePaths, CLOCK, ...records, databasePath, openDatabase, claimedWorkerId,
    prepareWorkerSlot: prepareWorkerSlot.bind(undefined, databasePaths), prepareRunning: running, prepareDelegationOwners, terminalizeForTrust,
    terminalFailureRequest: failure, terminalSuccessRequest: terminalSuccessRequest.bind(undefined, CLOCK) };
}
