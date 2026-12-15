import { createBoundProfileFixture, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import assert from "node:assert/strict";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { RunResultRecordSchema, deriveCheckpointOutputDigest, deriveTerminalDependencyDigest, type RunResultRecord } from "../../../../src/models/run/result.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { EXIT_RUN_ID, seedPersonLookupExitRun } from "../../fixtures/receipt-run-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";

export interface Fixture {
  readonly run: RunRecord;
  readonly result: RunResultRecord;
  readonly checkpoints: readonly RunCheckpointRecord[];
}

const STEP = "crm-read";

const ASSERTED_AT = "2026-08-04T00:10:00.000Z";

const ASSERTED_NODE = "active-status";

const OMITTED_NODE = "crm-dates";

const TYPED_FACT = "a1ZVr000004TypedMAC";

type Overrides = Readonly<{
  stepOmissions?: readonly { readonly step: string; readonly facts: Record<string, string> }[];
  dropAssertedCheckpoint?: boolean;
  citeAssertedAsResolved?: boolean;
  dropAssertionMarker?: boolean;

  citeForeignSchemaHash?: boolean;
  citeForeignOutputDigest?: boolean;
  citeAssertedAsNotRun?: boolean;
  dropAssertedDependency?: boolean;
}>;

function omissionResult(storedResult: RunResultRecord, asserted: RunCheckpointRecord, overrides?: Overrides) {
  const foreign = deriveCheckpointOutputDigest({ schemaHash: asserted.output.schemaHash, value: { foreign: true } });

  const dependencies = storedResult.dependencies
    .filter((dependency) => !(
      overrides?.dropAssertedDependency === true && String(dependency.nodeId) === ASSERTED_NODE
    ))
    .map((dependency) => {
      if (String(dependency.nodeId) === ASSERTED_NODE) {
        if (overrides?.citeAssertedAsResolved === true) return dependency;
        if (overrides?.citeAssertedAsNotRun === true) {
          return { state: "not-run" as const, nodeId: dependency.nodeId, reason: "step-omitted" as const };
        }
        return {
          state: "asserted" as const,
          nodeId: dependency.nodeId,
          step: STEP,
          assertedAt: ASSERTED_AT,
          outputSchemaHash: overrides?.citeForeignSchemaHash === true ? foreign : asserted.output.schemaHash,
          outputDigest: overrides?.citeForeignOutputDigest === true
            ? foreign
            : deriveCheckpointOutputDigest(asserted.output),
        };
      }
      if (String(dependency.nodeId) === OMITTED_NODE) {
        return { state: "not-run" as const, nodeId: dependency.nodeId, reason: "step-omitted" as const };
      }
      return dependency;
    });

  const result = RunResultRecordSchema.parse({
    ...storedResult,
    dependencies,
    dependencyDigest: deriveTerminalDependencyDigest(dependencies),
  });
  return result;
}

async function omission(openDatabase: () => Promise<AuthorityDatabase>, overrides?: Overrides): Promise<Fixture> {
  const database = await openDatabase();
  const seeded = database.withAuthorityTransaction(() => seedPersonLookupExitRun(database));
  const storedResult = database.authority.runResults.get(EXIT_RUN_ID);
  assert.ok(storedResult !== undefined, "the seeded exit run must have a terminal result");

  const checkpoints = seeded.checkpoints.map((row) => RunCheckpointRecordSchema.parse(row));
  const assertedSource = checkpoints.find((row) => String(row.nodeId) === ASSERTED_NODE);
  assert.ok(assertedSource !== undefined, `the seed must hold a ${ASSERTED_NODE} checkpoint`);

  const asserted = RunCheckpointRecordSchema.parse({
    ...assertedSource,
    ...(overrides?.dropAssertionMarker === true
      ? {}
      : { assertion: { step: STEP, assertedAt: ASSERTED_AT } }),
    provenance: assertedSource.provenance.map((fact) => ({
      path: fact.path,
      source: "operator",
      observedAt: ASSERTED_AT,
      originalObservedAt: ASSERTED_AT,
    })),
  });
  const result = omissionResult(storedResult, asserted, overrides);
  const stepOmissions = overrides?.stepOmissions
    ?? [{ step: STEP, facts: { recordId: TYPED_FACT } }];
  const run = RunRecordSchema.parse({
    ...seeded.run,
    envelope: {
      ...seeded.run.envelope,
      ...(stepOmissions.length === 0 ? {} : { stepOmissions }),
    },
  });

  return {
    run,
    result,
    checkpoints: overrides?.dropAssertedCheckpoint === true
      ? checkpoints.filter((row) => String(row.nodeId) !== ASSERTED_NODE)
      : checkpoints.map((row) => (String(row.nodeId) === ASSERTED_NODE ? asserted : row)),
  };
}

export function createStepOmissionTestWorld(profileFixture: () => Promise<BoundProfileStorageFixture> = createBoundProfileFixture) {
  const profiles: BoundProfileStorageFixture[] = [];
  const databases: AuthorityDatabase[] = [];
  async function openDatabase(): Promise<AuthorityDatabase> {
    const profile = await profileFixture();
    profiles.push(profile);
    const clock = manualClock(new Date("2026-08-04T00:11:13.500Z"));
    const database = AuthorityDatabase.open(
      { path: profile.path, busyTimeoutMs: 250, migrationOwner: "omission-receipt-test" },
      { clock },
    );
    testWorkerPorts(database, clock, { path: profile.path, descriptor: personLookupDescriptor, poolIndex: 1 });
    databases.push(database);
    return database;
  }
  const omittedStepFixture = (overrides?: Overrides) => omission(openDatabase, overrides);
  const cleanup = async () => {
    for (const database of databases.splice(0)) database.close();
    for (const profile of profiles.splice(0)) await profile.close();
  };
  return { databases, STEP, TYPED_FACT, omittedStepFixture, ASSERTED_AT, ASSERTED_NODE, OMITTED_NODE, cleanup };
}
