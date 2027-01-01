import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { admitProtectedInput } from "../../../../src/backend/runs/start/protected-input.js";
import { createCredentialSecretSource, readAdmittedProfileIdentity } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunInputStorage, RunRecord } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials } from "../../helpers/admission-fixture.js";
import type { PrepareJourney } from "../../helpers/backend/dashboard-journey-process.js";
import { runRecordOf } from "../../helpers/backend/dashboard-run-seeds.js";
import { personLookupDescriptor, separationsDescriptor } from "../../helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT } from "../../helpers/separations-composition-data.js";
import { bindFixtureLogFiles } from "../../helpers/storage/captured-logs.js";
import { CONFIG_SNAPSHOT, HASH_A } from "../phase1c-contract-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";

function seedQueuedRun(store: AuthorityDatabase, run: RunRecord, title: string, queuedAttempt = run.envelope.attempt) {
  assert.equal(store.authority.runs.enqueue(run).state, "inserted");
  const publication = { actorId: LOCAL_OPERATOR_ACTOR_ID, title };
  store.authority.runStateFacts.admit(run.envelope.runId, { kind: "admitted", ...publication, subtitle: null });
  const writer = createTimelineEmitter({ repository: store.authority.timelineEvents, clock: systemClock });
  const queued = { ...run, envelope: { ...run.envelope, attempt: queuedAttempt } };
  writer.emit(runQueuedSpanEvent({ run: queued, ...publication }));
  return writer;
}

function cancelSeededRun(store: AuthorityDatabase, run: RunRecord) {
  const { runId, enqueuedAt: endedAt } = run.envelope;
  assert.equal(testRunService(store, systemClock).transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt } }).state, "applied");
}

function seedEndedRun(store: AuthorityDatabase, run: RunRecord, explicit: boolean) {
  const { runId, workflow, traceId, attempt, enqueuedAt: at } = run.envelope;
  const writer = seedQueuedRun(store, run, "Person Lookup");
  const task = { kind: "task", ts: at, runId, workflow, traceId, attempt };
  const search = { ...task, spanPath: `${traceId}/searching#1` };
  writer.emit({ ...search, t: "span.started", parentSpanPath: traceId, name: "Search for person" });
  writer.emit({ ...search, t: "span.ended", outcome: "done" });
  writer.emit({ ...task, t: "span.started", spanPath: `${traceId}/search-identity#1`, parentSpanPath: traceId, name: "Resolve UCPath identity" });
  if (explicit) {
    const stopped = { ...task, spanPath: `${traceId}/cross-verify#1` };
    writer.emit({ ...stopped, t: "span.started", parentSpanPath: traceId, name: "Cross-check identity" });
    writer.emit({ ...stopped, t: "span.ended", outcome: "cancelled" });
  }
  cancelSeededRun(store, run);
}

const GATE_HISTORIES = ["current", "prior-open", "prior-resolved"] as const;
type GateHistory = (typeof GATE_HISTORIES)[number];

function separationsRunInput({ machine, admission }: Parameters<PrepareJourney>[0],
  credentials: ReturnType<typeof boundProfileCredentials>): RunInputStorage {
  const { input, canonicalInput } = separationsDescriptor;
  const source = createCredentialSecretSource(credentials, () => readAdmittedProfileIdentity(machine, admission));
  const [admitted] = admitProtectedInput(separationsDescriptor, [{ documentNumber: COMPOSITION_DOCUMENT }], source);
  assert.ok(admitted, "the synthetic Separations input was admitted");
  return {
    raw: admitted.raw,
    parsed: {
      schemaHash: deriveSchemaHash(canonicalInput, "output"),
      value: canonicalInput.parse(input.parse(admitted.admitted)),
      protectedBindings: [...admitted.bindings],
    },
    ingressSchemaHash: deriveSchemaHash(input, "input"),
  };
}

function seedCancelledGate(store: AuthorityDatabase, run: RunRecord, history: GateHistory) {
  const { runId, workflow, traceId, attempt, enqueuedAt: at } = run.envelope;
  const firstAttempt = PositiveIntSchema.parse(1);
  const writer = seedQueuedRun(store, run, "Separations", firstAttempt);
  const first = { ts: at, runId, workflow, traceId, attempt: firstAttempt, spanPath: traceId };
  writer.emit({ ...first, t: "gate.opened", gate: "identity-approval" });
  if (history === "prior-resolved") {
    writer.emit({ ...first, t: "gate.resolved", gate: "identity-approval", resolutionKey: "approved", resultHash: HASH_A });
  }
  if (attempt > 1) writer.emit({ ...first, t: "run.requeued", cause: "recovery", nextAttempt: attempt });
  cancelSeededRun(store, run);
}

export function endedLogsJourney() {
  const at = systemClock.now().toISOString();
  const runs = [true, false].map((explicit, i) =>
    ({ explicit, run: runRecordOf({ seed: 3977 + i, descriptor: personLookupDescriptor, enqueuedAt: at }) }));
  const gateRuns = GATE_HISTORIES.map((history, index) => ({
    history,
    run: runRecordOf({ seed: 3979 + index, workflow: separationsDescriptor.id, descriptor: separationsDescriptor,
      enqueuedAt: at, dryRun: true, attempt: history === "current" ? 1 : 2 }),
  }));
  const prepare: PrepareJourney = profile => {
    const { admission, path } = profile;
    const credentials = boundProfileCredentials(admission);
    using store = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "ended-logs-journey" }, { clock: systemClock, credentials });
    using _logs = bindFixtureLogFiles(store, profile);
    const config = resolveConfigWithProvenance({}, { primaryDisplay: null }, systemClock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
    store.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, ...config, capturedAt: at });
    const input = separationsRunInput(profile, credentials);
    for (const { history, run } of gateRuns) {
      seedCancelledGate(store, { ...run, input, envelope: { ...run.envelope, configFingerprint: config.fingerprint } }, history);
    }
    for (const { explicit, run } of runs) {
      seedEndedRun(store, { ...run, envelope: { ...run.envelope, configFingerprint: config.fingerprint } }, explicit);
    }
  };
  return { runs: runs.map(({ explicit, run }) => ({ explicit, runId: run.envelope.runId })),
    gateRuns: gateRuns.map(({ history, run }) => ({ history, runId: run.envelope.runId })), prepare };
}
