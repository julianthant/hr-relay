import { CONFIG_SNAPSHOT } from "../support/fixtures/phase1c-contract-fixtures.js";
import { testWorkerPorts } from "../support/fixtures/run-lifecycle-fixtures.js";
import { currentBuildId } from "../../src/backend/runtime/build-id.js";
import type { TestClock } from "../../src/rules/time/clock.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import type { RunRecord } from "../../src/models/run/record.js";
import type { AuthorityDatabase } from "../support/helpers/synthetic-storage-admission.js";
import { SeparationsCanonicalInput, SeparationsInput } from "../../src/workflows/separations/workflow.js";
import { PersonLookupCanonicalInput } from "../../src/workflows/person-lookup/workflow.js";
import { separationsDescriptor, personLookupDescriptor } from "../support/helpers/registered-workflows.js";

const CONFIG_FINGERPRINT = CONFIG_SNAPSHOT.fingerprint;
const INGRESS_SCHEMA_HASH = "a".repeat(64);
const PERSON_LOOKUP_INPUT_HASH = deriveSchemaHash(PersonLookupCanonicalInput, "output");
const SEPARATIONS_INPUT_HASH = deriveSchemaHash(SeparationsCanonicalInput, "output");
const CONFIG_SNAPSHOT_ID = CONFIG_SNAPSHOT.configSnapshotId;
export const APP_VERSION = "0.1.0";

export const ID_SPACE = Object.freeze({
  run: 0,
  item: 100_000_000,
  failure: 200_000_000,
  outbox: 300_000_000,
});

export function uuidOf(seed: number): string {
  const digits = String(seed).padStart(12, "0");
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-4000-8000-${digits}`;
}

function traceOf(seed: number): string {
  const seconds = seed % 86_400;
  const hh = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return `pl-${hh}${mm}${ss}-${(seed % 65_536).toString(16).padStart(4, "0")}`;
}

export interface SeedContext {
  readonly path: string;
  readonly workers: Map<string, string>;
  readonly database: AuthorityDatabase;
  readonly clock: TestClock;
  readonly spans: { emit(event: unknown): void };
  readonly notes: { emitNote(input: unknown): unknown };
}

export interface RunSpec {
  readonly seed: number;
  readonly day: string;
  readonly title: string;
  readonly separations?: boolean;
  readonly shape?: "single" | "operation" | "operation-member";
  readonly parentSeed?: number;
}

function instantOf(day: string, seed: number): Date {
  const at = new Date(`${day}T09:00:00.000-07:00`);
  return new Date(at.getTime() + (seed % 20_000) * 1000);
}

function prepareRun(context: SeedContext, spec: RunSpec) {
  const descriptor = spec.separations === true ? separationsDescriptor : personLookupDescriptor;
  const rawInput = spec.separations === true ? { documentNumber: String(4510 + spec.seed), timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST" } : { emplId: "10873698" };
  const parsedInput = spec.separations === true ? SeparationsInput.parse(rawInput) : { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false };
  const resolvedInstance = spec.separations === true ? { kuali: "prod", ucpath: "prod", "new-kronos": "prod" } : { ucpath: "prod", crm: "prod" };
  const runId = uuidOf(ID_SPACE.run + spec.seed);
  const traceId = traceOf(spec.seed);
  const shape = spec.shape ?? "single";
  const at = instantOf(spec.day, spec.seed);
  const now = at.toISOString();
  context.clock.setWall(at);
  const parent = spec.parentSeed === undefined
    ? undefined
    : {
      runId: uuidOf(ID_SPACE.run + spec.parentSeed),
      tracePrefix: traceOf(spec.parentSeed),
      edgeId: "members",
    };
  return { descriptor, rawInput, parsedInput, resolvedInstance, runId, traceId, shape, now, parent } as const;
}

export function enqueueRun(context: SeedContext, spec: RunSpec): RunRecord {
  const prepared = prepareRun(context, spec);
  const { descriptor, rawInput, parsedInput, resolvedInstance, runId, traceId, shape, now, parent } = prepared;
  const inserted = context.database.authority.runs.enqueue({
    envelope: {
      runId,
      workflow: descriptor.id,
      itemId: uuidOf(ID_SPACE.item + spec.seed),
      traceId,
      descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint,
      buildId: currentBuildId(),
      resolvedInstance,
      configFingerprint: CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT_ID,
      ...(parent === undefined ? {} : { parent }),
      shape,
      priority: "interactive",
      dryRun: false,
      attempt: 1,
      enqueuedAt: now,
    },
    input: {
      raw: rawInput,
      parsed: {
        protectedBindings: spec.separations === true ? [{ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName", valueId: uuidOf(spec.seed + ID_SPACE.item) }] : [],
        schemaHash: spec.separations === true ? SEPARATIONS_INPUT_HASH : PERSON_LOOKUP_INPUT_HASH,
        value: parsedInput,
      },
      ingressSchemaHash: INGRESS_SCHEMA_HASH,
    },
    lifecycle: { state: "queued" },
    claimGeneration: 0,

    appVersion: APP_VERSION,
    runNumber: context.database.authority.runs.nextWorkflowRunNumber(descriptor.id),
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  emitQueued(context, prepared, inserted.record, spec.title);
  return inserted.record;
}

function emitQueued(context: SeedContext, prepared: ReturnType<typeof prepareRun>, record: RunRecord, title: string) {
  const { descriptor, resolvedInstance, runId, traceId, shape, now, parent } = prepared;
  context.spans.emit({
    t: "run.queued",
    kind: "run",
    ts: now,
    workflow: descriptor.id,
    runId,
    attempt: 1,
    traceId,
    spanPath: traceId,
    itemId: record.envelope.itemId,
    ...(parent === undefined ? {} : { parentRunId: parent.runId }),
    shape,
    priority: "interactive",
    dryRun: false,
    actorId: "local-operator",
    title,
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    resolvedInstance,
    configFingerprint: CONFIG_FINGERPRINT,
    configSnapshotId: CONFIG_SNAPSHOT_ID,
  });
}

export function startRunning(context: SeedContext, spec: RunSpec, workerLabel: string, nodeId: string): RunRecord {
  const descriptor = spec.separations === true ? separationsDescriptor : personLookupDescriptor;
  const workerId = fixtureWorker(context, descriptor, workerLabel);
  const enqueued = enqueueRun(context, spec);
  return claimRunning(context, descriptor, workerId, { nodeId, now: enqueued.envelope.enqueuedAt, expectedRunId: enqueued.envelope.runId });
}

export function fixtureWorker(context: SeedContext, descriptor: typeof personLookupDescriptor | typeof separationsDescriptor, workerLabel: string): string {
  const ordinals = context.database.authority.workerSlots.list(descriptor.id);
  const previous = ordinals.find(slot => slot.workerId === context.workers.get(workerLabel) && slot.retiredAt === null);
  if (previous === undefined) testWorkerPorts(context.database, context.clock, { path: context.path, descriptor, poolIndex: ordinals.length + 1 });
  const slot = previous ?? context.database.authority.workerSlots.list(descriptor.id).at(-1);
  if (slot === undefined) throw new Error("perf-worker-slot-missing");
  context.workers.set(workerLabel, slot.workerId);
  return slot.workerId;
}

export function claimRunning(context: SeedContext, descriptor: typeof personLookupDescriptor | typeof separationsDescriptor, workerId: string,
  { nodeId, now, expectedRunId }: { nodeId: string; now: string; expectedRunId?: string }): RunRecord {
  const claimMember1 = context.database.authority.workerSlots.get(workerId);
  if (claimMember1 === undefined) throw new Error("fixture-claim-member-required");
  const claimed = context.database.authority.runs.claimNext({ workflow: descriptor.id,
    workerId,
    now,
  });
  if (claimed.state !== "claimed") {
    throw new Error(`perf claim by ${workerId} was ${claimed.state}`);
  }
  const runId = claimed.run.envelope.runId;
  if (expectedRunId !== undefined && runId !== expectedRunId) {
    throw new Error(
      `claimNext took ${runId}, not the just-enqueued ${expectedRunId}; the perf seeder's `
      + "claim ordering is wrong and every status below it would be mislabelled",
    );
  }
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const claimFields = { workerId, claimedAt: now, heartbeatAt: now };

  context.spans.emit({
    t: "run.claimed",
    ts: now,
    workflow: descriptor.id,
    runId,
    attempt: 1,
    traceId: claimed.run.envelope.traceId,
    spanPath: claimed.run.envelope.traceId,
    workerId,
  });

  const validating = context.database.authority.runs.transition({
    runId,
    expectedVersion: claimed.run.version,
    claim,
    lifecycle: { state: "validating", ...claimFields },
    now,
  });
  if (validating.state !== "applied") throw new Error(`run ${runId} did not enter validating`);
  const running = context.database.authority.runs.transition({
    runId,
    expectedVersion: validating.run.version,
    claim,
    lifecycle: { state: "running", ...claimFields, currentNodeId: nodeId },
    now,
  });
  if (running.state !== "applied") throw new Error(`run ${runId} did not enter running`);
  return running.run;
}
