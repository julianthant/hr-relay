import { notificationInboxView, notificationView } from "../../../../../src/backend/app/composition/dashboard/notification-model.js";
import { startColdModel, readModelChanges } from "../../../../../src/backend/storage/sqlite/read-model/model-entities.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNotificationCompositionTestWorld, createTestTrustNotifications as createTrustNotifications } from "../../../../support/helpers/backend/notification-composition-world.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../../src/models/failures/error-catalog.js";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readNotificationSources, collectNotificationSources } from "../../../../support/helpers/backend/notification-source-oracle.js";
import { createModelNotificationSourceReader } from "../../../../../src/backend/app/composition/dashboard/notification-sources.js";
import { createNotificationObserver, type NotificationObservation } from "../../../../../src/backend/runs/notifications/observation.js";
import type { RunRecord } from "../../../../../src/models/run/record.js";
import type { FailureRecord } from "../../../../../src/models/trust/failure.js";
import { seedUnknownContactWrite } from "../../../../support/helpers/backend/unknown-contact-write.js";
import contactFixture from "../../../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { UcpathContactPageSnapshotSchema } from "../../../../../src/models/ui/ucpath-emergency-contact.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../../../src/models/workflows/emergency-contact-member/input.js";
import { interpretContactPage } from "../../../../../src/backend/systems/ucpath/driver/contact-operation.js";
import { approvedEmergencyContact, contactEffect, planEmergencyContact } from "../../../../../src/rules/ucpath/emergency-contact.js";
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { seedPersonLookupExitRun } from "../../../../support/fixtures/receipt-run-fixtures.js";
import { cleanReceiptOf, failureRecordOf, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase, syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { sha256Hex } from "../../../../../src/rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";
import { measureNotificationScan } from "../../../../../scripts/bench/notification-scan.js";
import { createDashboardPortTestWorld } from "../../../../support/helpers/backend/dashboard-port-world.js";
import { writeDashboardBuildIdentity } from "../../../../../src/backend/app/composition/dashboard/build-identity.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { createEmergencyContactRetryWorld } from "../../../../support/helpers/backend/emergency-contact-retry-world.js";
import { FailureFingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { scaledMs } from "../../../../support/time-scale.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { fixture, seedRun } = createNotificationCompositionTestWorld(profileFixtures.create);


const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function retainedFailure(f: Awaited<ReturnType<typeof fixture>>, run: RunRecord, seed: number, code: string) {
  return { ...failureRecordOf({ seed, code }), runId: run.envelope.runId,
    workflowId: run.envelope.workflow, traceId: run.envelope.traceId, attempt: run.envelope.attempt,
    occurredAt: f.clock.now().toISOString() };
}
function receiptOf(run: RunRecord, seed: number) {
  return { ...cleanReceiptOf({ seed }), runId: run.envelope.runId, workflowId: run.envelope.workflow,
    traceId: run.envelope.traceId, attempt: run.envelope.attempt, descriptorFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint };
}
function failRun(f: Awaited<ReturnType<typeof fixture>>, seed: number, code: string) {
  const run = seedRun(f, runRecordOf({ seed, claimGeneration: 1, lifecycle: { state: "running",
    workerId: "person-lookup-worker-1", claimedAt: f.clock.now().toISOString(), heartbeatAt: f.clock.now().toISOString() } }));
  const failure = { ...retainedFailure(f, run, seed, code), nodeId: "searching", taskId: "ucpath/search-person-org" };
  if (run.lifecycle.state !== "running") throw new Error("fixture not running");
  f.db.runLifecycle.terminalizeFailure(personLookupDescriptor, { failure, authorization: { kind: "failed", runId: run.envelope.runId,
    workflowId: run.envelope.workflow, attempt: run.envelope.attempt, descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: run.envelope.contractFingerprint, expectedVersion: run.version,
    claim: { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration }, authorizedAt: f.clock.now().toISOString(), failureId: failure.failureId } });
}
function countSourcePageQueries() {
  using sqlite = new DatabaseSync(":memory:");
  const prototype = Object.getPrototypeOf(sqlite.prepare("SELECT 1")) as {
    all: (this: StatementSync, ...args: SQLInputValue[]) => ReturnType<StatementSync["all"]>;
  };
  const original = prototype.all;
  let queries = 0;
  const spy = vi.spyOn(prototype, "all").mockImplementation(function (this: StatementSync, ...args: SQLInputValue[]) {
    if (this.sourceSQL.includes("OR EXISTS (SELECT 1 FROM run_failures")) queries += 1;
    return original.apply(this, args);
  });
  return { queries: () => queries, stop: () => { spy.mockRestore(); } };
}
describe("canonical notification producers", () => {
  it("retries an actual failed publication without folding its source twice", async () => {
    const f = await fixture();
    try {
      seedRun(f, runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId: "confirm", parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      let fail = true, healthReads = 0, reads = 0;
      const observer = createNotificationObserver({ read: () => ++reads === 1 ? readNotificationSources(f.db) : { observations: [], diagnostics: [] }, health: async () => { healthReads += 1; }, inbox: { publish: async (event, source) => { if (fail) throw new Error("private publication error"); return f.inbox.publish(event, source); } } });
      await observer.observe(); expect(observer.status()).toEqual({ state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 1 }); expect(healthReads).toBe(1);
      fail = false; await observer.observe(); await observer.observe();
      expect(observer.status()).toEqual({ state: "ready", pending: 0 }); expect(f.inbox.list("local-operator")[0].count).toBe(1);
      await observer.stop();
    } finally { await f.close(); }
  });
  it("reads the runs once while the store key is unchanged and again after a write", async () => {
    const f = await fixture();
    const counter = countSourcePageQueries();
    try {
      seedRun(f, runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId: "confirm", parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      const first = readNotificationSources(f.db);
      expect(first.observations).toHaveLength(1);
      expect(counter.queries()).toBe(1);
      expect(readNotificationSources(f.db)).toEqual({ observations: [], diagnostics: first.diagnostics });
      expect(counter.queries()).toBe(1);
      seedRun(f, runRecordOf({ seed: 2, lifecycle: { state: "parked-gate", gateId: "confirm", parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      expect(readNotificationSources(f.db).observations).toHaveLength(2);
      expect(counter.queries()).toBe(2);
    } finally { counter.stop(); await f.close(); }
  });
  it("reuses the scan across its own health writes and unrelated generation changes", async () => {
    const f = await fixture();
    const counter = countSourcePageQueries();
    try {
      seedRun(f, runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId: "confirm",
        parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      expect(readNotificationSources(f.db).observations).toHaveLength(1);
      expect(counter.queries()).toBe(1);
      const generation = f.db.getMeta().authorityGeneration;
      const now = f.clock.now().toISOString();
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false,
        occurrence: 0, observedAt: now, createdAt: now, samples: [] }));
      expect(f.db.getMeta().authorityGeneration).toBeGreaterThan(generation);
      expect(readNotificationSources(f.db)).toEqual({ observations: [], diagnostics: [] });
      expect(counter.queries()).toBe(1);
    } finally { counter.stop(); await f.close(); }
  });
  it("reuses the candidate index after an unrelated commit and delivers an intervening publication in failure order", async () => {
    const f = await fixture();
    try {
      for (const seed of [1, 2, 3]) {
        f.clock.advanceWall(1000);
        failRun(f, seed, "REPEATED_TEST_FAILURE");
      }
      const lanes = createComposedDashboardReadHost({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, start: "parallel", lanes: ["navigation", "model"] });
      try {
        const model = lanes.model;
        if (model === undefined) throw new Error("missing notification model");
        const read = createModelNotificationSourceReader(model);
        const first = await read();
        expect(first.observations.map(item => item.event.kind)).toEqual(["run-failed", "run-failed", "run-failed", "repeating-failure"]);

        const now = f.clock.now().toISOString();
        const generation = f.db.getMeta().authorityGeneration;
        f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false,
          occurrence: 0, observedAt: now, createdAt: now, samples: [] }));
        expect(f.db.getMeta().authorityGeneration).toBeGreaterThan(generation);
        expect(await read()).toEqual({ observations: [], diagnostics: [] });

        const earlier = first.observations[0], repeated = first.observations[3].event;
        if (earlier.event.kind !== "run-failed" || repeated.kind !== "repeating-failure") throw new Error("fixture failure observations missing");
        const { failureId, runId } = earlier.event;
        const event = { ...repeated, failureId, runId };
        const source = { identity: sha256Hex(`notification-occurrence:repeating-failure:${failureId}`), occurredAt: earlier.source.occurredAt };
        await f.inbox.publish(event, source);
        expect((await read()).observations).toEqual(first.observations);
        await f.inbox.publish(earlier.event, earlier.source);
        expect((await read()).observations).toEqual(first.observations.slice(1));
      } finally { await lanes.close(); }
    } finally { await f.close(); }
  });
  it("tracks peer failures, publications, gate resolution and current receipt evidence at the committed sequence", async () => {
    const f = await fixture();
    const lanes = createComposedDashboardReadHost({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, lanes: ["navigation", "model"] });
    try {
      const model = lanes.model;
      if (model === undefined) throw new Error("missing notification model");
      const signal = AbortSignal.timeout(10_000);
      await model.open("notifications", signal);
      await model.open("notification-list", signal);
      const current = async () => {
        const seq = f.db.changes.capturedChangeKey().changeLogSeq;
        await model.whenAt(seq, signal);
        const view = model.body("notifications");
        expect(view?.seq).toBe(seq);
        const list = model.body("notification-list");
        expect(list?.seq).toBe(seq);
        return { sources: JSON.parse(view?.body ?? "null") as unknown, list: JSON.parse(list?.body ?? "null") as unknown };
      };
      failRun(f, 1, "REPEATED_TEST_FAILURE");
      const [failure] = readNotificationSources(f.db).observations;
      expect(await current()).toMatchObject({ sources: { observations: [failure] }, list: [] });
      await f.inbox.publish(failure.event, failure.source);
      expect(await current()).toMatchObject({ sources: { observations: [] }, list: [{ trigger: "failed" }] });
      const parked = seedRun(f, runRecordOf({ seed: 7, lifecycle: { state: "parked-gate", gateId: "confirm",
        parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } }));
      expect(await current()).toMatchObject({ sources: { observations: [{ event: { kind: "gate-opened" } }] } });
      expect(f.reader.transition({ commandId: id(7), runId: parked.envelope.runId,
        expectedVersion: parked.version, lifecycle: { state: "queued" } }).state).toBe("applied");
      expect(await current()).toMatchObject({ sources: { observations: [] }, list: [{ trigger: "failed" }] });
      const { run } = seedPersonLookupExitRun(f.db);
      expect(await current()).toMatchObject({ sources: { diagnostics: ["NOTIFICATION_RECEIPT_MISSING"] } });
      f.db.authority.evidenceReceipts.insert(receiptOf(run, 3));
      expect(await current()).toMatchObject({ sources: { observations: [{ event: { kind: "verified-done" } }], diagnostics: [] } });
    } finally {
      await lanes.close();
      await f.close();
    }
  });
  it("measures model delivery and reuse alongside an interactive navigation read after dashboard startup", async () => {
    const f = await fixture();
    try {
      failRun(f, 1, "REPEATED_TEST_FAILURE");
      const { run } = seedPersonLookupExitRun(f.db);
      f.db.authority.evidenceReceipts.insert(receiptOf(run, 3));
      const [failed] = readNotificationSources(f.db).observations.filter(item => item.event.kind === "run-failed");
      if (failed === undefined) throw new Error("fixture failure observation missing");
      await f.inbox.publish(failed.event, failed.source);

      const report = await measureNotificationScan(syntheticStateRoot(f.root), f.db, 1);
      expect(report.counts).toEqual({ runs: 2, failures: 1, receipts: 1, publications: 1 });
      expect(report.samples).toHaveLength(1);
      const [sample] = report.samples;
      expect(sample.listed).toBe(1);
      expect(sample.observations).toBe(1);
      expect(sample.diagnostics).toBe(0);
      expect(sample.startupMs).toBeGreaterThan(0);
      expect(sample.candidates).toBe(2);
      expect(sample.seq).toBe(f.db.changes.capturedChangeKey().changeLogSeq);
      expect(sample.warmMs).toBeGreaterThan(0);
      expect(sample.scanMs).toBeGreaterThan(0);
      expect(sample.clickMs).toBeGreaterThan(0);
    } finally { await f.close(); }
  });
  it("crosses the third-failure threshold and publishes each captured native observation", async () => {
    const f = await fixture();
    try {
      for (let seed = 10; seed <= 12; seed += 1) {
        failRun(f, seed, "REPEATED_TEST_FAILURE");
        const before = readNotificationSources(f.db);
        expect(before.observations.filter(item => item.event.kind === "repeating-failure")).toHaveLength(seed === 12 ? 1 : 0);
        for (const item of before.observations) await f.inbox.publish(item.event, item.source);
        expect(readNotificationSources(f.db)).toEqual(before);
      }
      const beforeRestart = f.inbox.list("local-operator");
      await createTrustNotifications({ database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader }).observer.observe();
      expect(f.inbox.list("local-operator")).toEqual(beforeRestart);
      expect(beforeRestart.find(row => row.trigger === "repeating")?.count).toBe(1);
    } finally { await f.close(); }
  });
  it("counts distinct retained failure IDs and begins one repeating alert at three", async () => {
    const f = await fixture();
    try {
      for (let n = 1; n <= 4; n += 1) {
        failRun(f, n, "SUBJECT_MISMATCH");
        const rows = readNotificationSources(f.db).observations;
        expect(rows.filter(row => row.event.kind === "repeating-failure")).toHaveLength(Math.max(0, n - 2));
        for (const row of rows) await f.inbox.publish(row.event, row.source);
      }
      const rows = f.inbox.list("local-operator"); expect(rows.find(row => row.trigger === "repeating")?.count).toBe(2);
      for (const row of readNotificationSources(f.db).observations) await f.inbox.publish(row.event, row.source);
      expect(f.inbox.list("local-operator").find(row => row.trigger === "repeating")?.count).toBe(2);
      expect(JSON.stringify(rows)).not.toContain(failureRecordOf({ seed: 1, code: "SUBJECT_MISMATCH" }).summary);
    } finally { await f.close(); }
  });
  it("keeps the run-failed publication an interrupted profile already committed for a mismatch failure", async () => {
    const f = await fixture();
    try {
      failRun(f, 3, "SUBJECT_MISMATCH");
      const [mismatch] = readNotificationSources(f.db).observations;
      if (mismatch?.event.kind !== "subject-mismatch") throw new Error("fixture mismatch observation missing");
      const { kind: _kind, ...shared } = mismatch.event;
      await f.inbox.publish({ kind: "run-failed", ...shared, code: "SUBJECT_MISMATCH" }, { identity: sha256Hex(`notification-occurrence:run-failed:${mismatch.event.failureId}`), occurredAt: mismatch.source.occurredAt });
      const upgraded = readNotificationSources(f.db);
      expect(upgraded.observations.map(row => row.event.kind)).toEqual(["run-failed"]);
      for (const row of upgraded.observations) await f.inbox.publish(row.event, row.source);
      expect(f.inbox.list("local-operator")).toHaveLength(1);
    } finally { await f.close(); }
  });
  it("publishes one failure notice for a real failure and none for a cancelled run", async () => {
    const f = await fixture();
    try {
      const queued = seedRun(f, runRecordOf({ seed: 5 }));
      expect(testRunService(f.db, f.clock).transition({ commandId: id(5), runId: queued.envelope.runId, expectedVersion: queued.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }).state).toBe("applied");
      expect(readNotificationSources(f.db).observations).toEqual([]);
      failRun(f, 6, "SUBJECT_MISMATCH");
      for (const row of readNotificationSources(f.db).observations) await f.inbox.publish(row.event, row.source);
      expect(f.inbox.list("local-operator").map(row => row.trigger)).toEqual(["failed"]);
    } finally { await f.close(); }
  });
  it("publishes only verified canonical receipts and refuses mismatched evidence", async () => {
    const f = await fixture();
    try {
      expect(readNotificationSources(f.db).observations).toEqual([]);
      const { run } = seedPersonLookupExitRun(f.db);
      f.db.authority.evidenceReceipts.insert(receiptOf(run, 1));
      expect(readNotificationSources(f.db).observations.map(row => row.event.kind)).toEqual(["verified-done"]);
    } finally { await f.close(); }
  });
  it("reads retained native failures and receipts across reopen without replay", async () => {
    const f = await fixture();
    try {
      const { run } = seedPersonLookupExitRun(f.db);
      f.db.authority.evidenceReceipts.insert(receiptOf(run, 3));
      failRun(f, 3, "SUBJECT_MISMATCH");
      const before = readNotificationSources(f.db);
      expect(before.observations.map(row => row.event.kind)).toEqual(["verified-done", "subject-mismatch"]);
      for (const row of before.observations) await f.inbox.publish(row.event, row.source);
      const rows = f.inbox.list("local-operator");
      const reopened = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "notification-reopen" }, { clock: f.clock });
      try {
        expect(readNotificationSources(reopened)).toEqual(before);
      } finally { reopened.close(); }
      const after = readNotificationSources(f.db);
      expect(after).toEqual(before);
      for (const row of after.observations) await f.inbox.publish(row.event, row.source);
      expect(f.inbox.list("local-operator")).toEqual(rows);
    } finally { await f.close(); }
  });
  it.each(["dry-run", "warnings", "missing", "mismatch", "corrupt"])("does not invent verified completion from %s canonical evidence", async kind => {
    const f = await fixture();
    try {
      if (kind === "dry-run") {
        const { run } = seedPersonLookupExitRun(f.db, { dryRun: true });
        f.db.authority.evidenceReceipts.insert(receiptOf(run, 4));
        expect(readNotificationSources(f.db).observations).toEqual([]);
        return;
      }
      const run = kind === "missing" ? seedRun(f, runRecordOf({ seed: 4, lifecycle: { state: "queued" } })) : seedPersonLookupExitRun(f.db).run;
      if (kind === "missing") {
        expect(() => f.db.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version,
          now: f.clock.now().toISOString(), lifecycle: { state: "terminal", outcome: "done", endedAt: f.clock.now().toISOString() } })).toThrow();
      } else {
        const receipt = { ...cleanReceiptOf({ seed: 4 }), runId: run.envelope.runId, workflowId: run.envelope.workflow,
          traceId: run.envelope.traceId, attempt: run.envelope.attempt, descriptorFingerprint: run.envelope.contractFingerprint,
          configFingerprint: run.envelope.configFingerprint,
          ...(kind === "warnings" ? { result: "done-with-warnings", confidence: "partial", warnings: [{ id: id(700), code: "WARN", summary: "private receipt", loadBearing: false, evidence: [] }] } : {}),
          ...(kind === "mismatch" ? { configFingerprint: "cd".repeat(32) } : {}),
          ...(kind === "corrupt" ? { confidence: "invalid" } : {}) };
        if (kind === "corrupt") expect(() => f.db.authority.evidenceReceipts.insert(receipt)).toThrow();
        else f.db.authority.evidenceReceipts.insert(receipt);
      }
      if (kind === "mismatch") expect(() => readNotificationSources(f.db)).toThrow(/NOTIFICATION_RECEIPT_IDENTITY_MISMATCH/);
      else expect(readNotificationSources(f.db).observations).toEqual([]);
      expect(f.inbox.list("local-operator")).toEqual([]);
    } finally { await f.close(); }
  });
});

it("reports a real successful run's missing completion receipt through observer status without read writes", async () => {
  const f = await fixture();
  try {
    const { run } = seedPersonLookupExitRun(f.db);
    expect(run.envelope.dryRun).toBe(false);
    expect(run.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    expect(f.db.authority.runResults.get(run.envelope.runId)).toBeDefined();
    expect(f.db.authority.evidenceReceipts.listByRun(run.envelope.runId)).toEqual([]);
    const before = f.db.getMeta();
    const first = readNotificationSources(f.db);
    expect.soft(first).toEqual({ observations: [], diagnostics: ["NOTIFICATION_RECEIPT_MISSING"] });
    expect(readNotificationSources(f.db)).toEqual(first);
    expect(f.db.getMeta()).toEqual(before);
    expect(f.db.authority.evidenceReceipts.listByRun(run.envelope.runId)).toEqual([]);
    const observer = createNotificationObserver({ read: () => readNotificationSources(f.db), inbox: f.inbox, health: async () => undefined });
    try {
      await observer.observe();
      expect.soft(observer.status()).toEqual({ state: "failed", code: "NOTIFICATION_RECEIPT_MISSING", pending: 1 });
      expect(formatErrorCatalogFailure(createErrorCatalogFailure("NOTIFICATION_RECEIPT_MISSING", {})).text).toBe("Some notifications may be missing.");
      expect(f.inbox.list("local-operator")).toEqual([]);
      expect(f.db.getMeta()).toEqual(before);
      f.db.authority.evidenceReceipts.insert(receiptOf(run, 7));
      await observer.observe();
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
      expect(f.inbox.list("local-operator").map(row => row.trigger)).toEqual(["verified-done"]);
      const settled = f.db.getMeta();
      expect(readNotificationSources(f.db).diagnostics).toEqual([]);
      expect(f.db.getMeta()).toEqual(settled);
    } finally { await observer.stop(); }
  } finally { await f.close(); }
});

it("does not report a missing completion receipt for queued or dry-run success", async () => {
  const f = await fixture();
  try {
    const queued = seedRun(f, runRecordOf({ seed: 91, lifecycle: { state: "queued" } }));
    const { run } = seedPersonLookupExitRun(f.db, { dryRun: true });
    expect(f.db.authority.evidenceReceipts.listByRun(queued.envelope.runId)).toEqual([]);
    expect(f.db.authority.evidenceReceipts.listByRun(run.envelope.runId)).toEqual([]);
    const before = f.db.getMeta();
    expect(readNotificationSources(f.db)).toEqual({ observations: [], diagnostics: [] });
    expect(f.db.getMeta()).toEqual(before);
  } finally { await f.close(); }
});

function expectedObservation(event: NotificationObservation["event"], occurrence: string, occurredAt: string): NotificationObservation {
  return { event, source: { identity: sha256Hex(`notification-occurrence:${event.kind}:${occurrence}`), occurredAt } };
}

function expectedRunObservations(f: Awaited<ReturnType<typeof fixture>>, run: RunRecord): NotificationObservation[] {
  const { runId, workflow: workflowId } = run.envelope;
  const state = run.lifecycle;
  if (state.state === "parked-gate") {
    return [expectedObservation({ kind: "gate-opened", runId, workflowId, gateId: state.gateId },
      `${runId}:${state.gateId}:${state.parkedAt}`, state.parkedAt)];
  }
  if (state.state === "parked-write") {
    return [expectedObservation({ kind: "write-parked", runId, workflowId, writeIntentId: state.writeIntentId },
      `${state.writeIntentId}:${String(state.intentGeneration)}:${state.parkedAt}`, state.parkedAt)];
  }
  const receipt = f.db.authority.evidenceReceipts.findByRun(runId);
  return receipt === undefined ? [] : [expectedObservation({ kind: "verified-done", runId, workflowId }, receipt.receiptId, receipt.generatedAt)];
}

function expectedFailureObservations(failures: FailureRecord[]): NotificationObservation[] {
  failures.sort((x, y) => x.occurredAt.localeCompare(y.occurredAt) || x.failureId.localeCompare(y.failureId));
  const repeated = failures.filter(failure => failure.code === "REPEATED_TEST_FAILURE");
  const thresholdFailure = repeated[2];
  return failures.flatMap(failure => {
    const { runId, workflowId, failureId, code, fingerprint, occurredAt } = failure;
    const observed = expectedObservation({ kind: "run-failed", runId, workflowId, failureId, code, failureFingerprint: fingerprint }, failureId, occurredAt);
    if (failure !== thresholdFailure) return [observed];
    const failureFingerprint = FailureFingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ workflow: workflowId, step: "searching", code })));
    const threshold = PositiveIntSchema.parse(3);
    return [observed, expectedObservation({ kind: "repeating-failure", runId, workflowId, failureId, failureFingerprint,
      occurrences: threshold, threshold }, failureId, occurredAt)];
  });
}

it("indexes ordered observations and diagnostics across run states and retained evidence", async () => {
  const f = await fixture();
  try {
    const now = f.clock.now().toISOString();
    const gate = { state: "parked-gate", gateId: "confirm", parkedAt: now, resumeAt: "collect" } as const;
    for (let seed = 200; seed < 305; seed++) seedRun(f, runRecordOf({ seed, lifecycle: gate }));
    for (const seed of [310, 311, 312]) failRun(f, seed, "REPEATED_TEST_FAILURE");
    const done = seedPersonLookupExitRun(f.db).run;
    const page = UcpathContactPageSnapshotSchema.parse(contactFixture.page);
    const contact = approvedEmergencyContact(EMERGENCY_CONTACT_MEMBER_EXAMPLE.record);
    seedUnknownContactWrite(f.db, { ...contact, plan: planEmergencyContact(interpretContactPage(page, contact), contactEffect(contact)) }, now, true);
    seedRun(f, runRecordOf({ seed: 321, lifecycle: { state: "queued" } }));
    const canonical = f.db.authority.runs.listPage({ offset: 0, limit: 1000 });
    const failures = expectedFailureObservations(canonical.flatMap(run => f.db.authority.failures.listByRun(run.envelope.runId)));
    expect(failures.map(row => row.event.kind)).toEqual(["run-failed", "run-failed", "run-failed", "repeating-failure"]);
    const ordered = () => [...canonical.flatMap(run => expectedRunObservations(f, run)), ...failures];
    const lanes = createComposedDashboardReadHost({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, lanes: ["navigation", "model"] });
    try {
      if (lanes.model === undefined) throw new Error("missing notification model");
      const read = createModelNotificationSourceReader(lanes.model);
      expect(await read()).toEqual({ observations: ordered(), diagnostics: ["NOTIFICATION_RECEIPT_MISSING"] });
      f.db.authority.evidenceReceipts.insert(receiptOf(done, 8));
      expect(await read()).toEqual({ observations: ordered(), diagnostics: [] });
    } finally { await lanes.close(); }
  } finally { await f.close(); }
});

it("reads a retained failure after the same run is reopened, paused, and running again", async () => {
  const started = performance.now();
  const world = createEmergencyContactRetryWorld();
  try {
    const f = await world.startAfterMemberFailure({ failedMemberOnly: true });
    const ready = performance.now();
    const signal = new AbortController().signal;
    f.control.failAccounting = true;
    expect((await f.canonical.step(f.parentRun, signal)).outcome.state).toBe("failed");
    const { runId } = f.parentRun.envelope;
    const [failure] = f.database.authority.failures.listByRun(runId);
    const failedChild = f.children().find(child => child.completion?.kind === "failed");
    if (failure === undefined || failedChild === undefined) throw new Error("fixture needs a failed parent and child");
    const [expected] = expectedFailureObservations([failure]);
    const observedFailure = () => collectNotificationSources(f.database).observations.filter(({ event }) => event.kind === "run-failed" && event.runId === runId);

    const failed = performance.now();
    f.control.failAccounting = false;
    expect(f.canonical.kernel.execute(f.runCommand("retry", failedChild)).state).toBe("applied");
    expect(f.current()).toMatchObject({ lifecycle: { state: "queued" }, pause: { state: "paused" } });
    const paused = performance.now();
    expect(observedFailure()).toEqual([expected]);
    const scanned = performance.now();
    expect((await f.canonical.step(f.parentRun, signal)).outcome.state).toBe("done");
    const retried = performance.now();
    expect(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state).toBe("applied");

    let runningObservations: NotificationObservation[] | undefined;
    f.hooks.onSpan = event => {
      if (event.t !== "span.started" || event.kind !== "task" || event.runId !== runId || !event.spanPath.includes("/read-result")) return;
      expect(f.current().lifecycle.state).toBe("running");
      runningObservations = observedFailure();
    };
    expect((await f.canonical.step(f.parentRun, signal)).outcome.state).toBe("done");
    expect(runningObservations).toEqual([expected]);
    console.info("Notification reopen phases (ms)", JSON.stringify({
      setup: Math.round(ready - started), accountingFailure: Math.round(failed - ready),
      reopen: Math.round(paused - failed), pausedScan: Math.round(scanned - paused),
      retry: Math.round(retried - scanned), resumeAndScan: Math.round(performance.now() - retried),
    }));
  } finally { await world.cleanup(); }
}, scaledMs(30_000));

it("leaves queued and dry-run success out of the scan source page", async () => {
  const f = await fixture();
  try {
    seedRun(f, runRecordOf({ seed: 95, lifecycle: { state: "queued" } }));
    seedPersonLookupExitRun(f.db, { dryRun: true });
    expect(f.db.authority.runs.listNotificationSourcePage({ offset: 0, limit: 100 })).toEqual([]);
  } finally { await f.close(); }
});

it("batched failure and receipt reads match the per-run reads", async () => {
  const f = await fixture();
  try {
    const queued = seedRun(f, runRecordOf({ seed: 92, lifecycle: { state: "queued" } }));
    const { run } = seedPersonLookupExitRun(f.db);
    f.db.authority.evidenceReceipts.insert(receiptOf(run, 6));
    const ids = [queued.envelope.runId, run.envelope.runId];
    const receipts = f.db.authority.evidenceReceipts.findByRuns(ids);
    expect([...receipts.keys()]).toEqual([run.envelope.runId]);
    expect(receipts.get(run.envelope.runId)).toEqual(f.db.authority.evidenceReceipts.findByRun(run.envelope.runId));
    expect(f.db.authority.evidenceReceipts.findByRuns([])).toEqual(new Map());
    const failures = f.db.authority.failures.listByRuns(ids);
    for (const id of ids) expect(failures.get(id) ?? []).toEqual(f.db.authority.failures.listByRun(id));
    expect(f.db.authority.failures.listByRuns([])).toEqual(new Map());
  } finally { await f.close(); }
});

it("publishes through the real app lane entry in built-bundle dashboard composition", async () => {
  const world = createDashboardPortTestWorld(() => {}, () => {});
  const clock = manualClock(new Date("2026-09-10T20:00:00.000Z"));
  try {
    const f = await world.createProfileFixture(clock);
    const repoRoot = f.workspace;
    cpSync("src", join(repoRoot, "src"), { recursive: true });
    mkdirSync(join(repoRoot, "config"), { recursive: true });
    for (const file of ["vite.dashboard.config.ts", "tsconfig.json", "config/dashboard-workflow-sources.json"]) copyFileSync(file, join(repoRoot, file));
    const distDir = join(repoRoot, "dist", "dashboard");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<!doctype html><title>Built dashboard</title>");
    writeDashboardBuildIdentity({ repoRoot, distDir });

    const { profile } = f.dashboardInput;
    const { database } = profile.runtime.storage.selectedContext(profile.token);
    if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const now = clock.now().toISOString();
    const workflow = personLookupDescriptor.id;
    const slot = database.withAuthorityTransaction(repos => admitFixtureSlot(repos, workflow, 1, now));
    const { run } = seedPersonLookupExitRun(database);
    database.authority.evidenceReceipts.insert(receiptOf(run, 5));
    database.withAuthorityTransaction(repos => {
      const pool = repos.workerPools.get(workflow);
      if (pool === undefined) throw new Error("fixture worker pool missing");
      const plan = repos.workerPools.plan({ workflow, expectedVersion: pool.version, desiredWorkers: 0, requestedBy: "local-operator", now });
      if (plan.state !== "applied") throw new Error("fixture worker pool reset refused");
      repos.workerSlots.retire({ workerId: slot.workerId, now });
    });
    expect(database.authority.notificationPublications.list()).toEqual([]);

    const dashboard = await world.composeDashboardRuntime({ ...f.dashboardInput, lifetimeLock: f.lifetime, repoRoot,
      isolation: rebuildRuntimeIsolation, env: {}, frontend: "built-bundle", preflightRunnerFactory: healthyRuntimePreflightRunners });
    try {
      await expect.poll(() => database.authority.notificationPublications.list().map(row => row.event), { timeout: scaledMs(10_000) })
        .toContainEqual({ kind: "verified-done", runId: run.envelope.runId, workflowId: run.envelope.workflow });
    } finally { await dashboard.stop(); }
  } finally { await world.cleanup(); }
}, scaledMs(20_000));

it("reuses inbox projections across a pool change and refreshes them after a notification update", async () => {
  const f = await fixture();
  try {
    await f.inbox.publish({ kind: "storage-degraded", concern: "backup", state: "failed", diagnosticFingerprint: "1".repeat(64) });
    const model = f.db.withAuthorityReadSnapshot(() => startColdModel(f.db));
    let seq = f.db.changes.capturedChangeKey().changeLogSeq;
    const render = () => f.db.withAuthorityReadSnapshot(() => notificationInboxView(model, f.db, f.db));
    const refresh = () => f.db.withAuthorityReadSnapshot(() => {
      const entries = f.db.changes.readChangePage(seq);
      expect(entries.length).toBeGreaterThan(0);
      const changes = readModelChanges(f.db, model, entries);
      notificationView.update(model, changes);
      model.globals = changes.globals;
      seq = f.db.changes.capturedChangeKey().changeLogSeq;
    });
    const first = render();
    const workflow = "person-lookup";
    f.db.withAuthorityTransaction(({ workerPools }) => workerPools.plan({ workflow, expectedVersion: workerPools.get(workflow)?.version ?? 0,
      desiredWorkers: 2, requestedBy: "local-operator", now: f.clock.now().toISOString() }));
    refresh();
    const unchanged = render();
    expect(unchanged.list).toBe(first.list);
    expect(unchanged.targets).toBe(first.targets);
    expect(unchanged.listed).toBe(first.listed);
    const { notificationId } = f.inbox.list("local-operator")[0];
    expect(unchanged.listed.get(notificationId)).toMatchObject({ notificationId, readState: "unread", revision: 1 });
    f.inbox.markRead(notificationId, 1);
    refresh();
    const changed = render();
    expect(changed.list).not.toEqual(first.list);
    expect(changed.targets).not.toBe(first.targets);
    expect(changed.listed).not.toBe(first.listed);
    expect(changed.listed.get(notificationId)).toMatchObject({ notificationId, readState: "read", revision: 2 });
  } finally { await f.close(); }
});
