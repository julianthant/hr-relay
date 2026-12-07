import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { afterAll, afterEach, it, vi } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import { AuthorityDatabase, doctorAuthorityStorage as doctorStore } from "../../../support/helpers/synthetic-storage-admission.js";

const hashedLabels = vi.hoisted((): string[] => []);
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const createHash: typeof actual.createHash = (algorithm, options) => {
    const hash = actual.createHash(algorithm, options);
    const update = hash.update.bind(hash);
    hash.update = (data: string | NodeJS.ArrayBufferView, encoding?: BufferEncoding) => {
      if (typeof data === "string" && data.startsWith("timeline:")) hashedLabels.push(data);
      return encoding === undefined ? update(data) : update(data, encoding);
    };
    return hash;
  };
  return { ...actual, createHash };
});

const cleanups: (() => void | Promise<void>)[] = [];
const { fixture } = createCredentialDoctorFixtures(cleanups);
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const context = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };
const REFUSED_SCOPE = /^span corpus (?:parent \S+|path component 1) could not be entered relative to its held parent \(EACCES\)$/u;

function refuseFirstScopeEntry() {
  const chdir = process.chdir.bind(process);
  const entries = { refused: 0 };
  vi.spyOn(process, "chdir").mockImplementation((directory: string) => {
    if (entries.refused === 0 && !isAbsolute(directory) && directory !== "..") {
      entries.refused += 1;
      throw Object.assign(new Error("fixture scope refusal"), { code: "EACCES" });
    }
    chdir(directory);
  });
  return entries;
}

it("reports a refused state-root scope entry as an invalid span stream, then reconciles from the original working directory", async () => {
  const f = await fixture();
  const original = process.cwd();
  const entries = refuseFirstScopeEntry();
  const refused = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
  assert.equal(entries.refused, 1);
  assert.equal(process.cwd(), original);
  assert.equal(refused.authority.state, "healthy");
  assert.ok(refused.spanAuthority.state === "unavailable");
  assert.equal(refused.spanAuthority.cause.code, "span-stream-invalid");
  assert.match(refused.spanAuthority.cause.summary, REFUSED_SCOPE);
  assert.equal(refused.tombstoneOrdinals.state, "unavailable");
  vi.restoreAllMocks();

  const observed = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);
  assert.equal(process.cwd(), original);
  assert.deepEqual(observed.spanAuthority, { state: "reconciled", streamRunCount: 0, liveRunCount: 0, deleted: [] });
  assert.deepEqual(observed.tombstoneOrdinals, { state: "available", findings: [] });
});

it("keeps authority.health unhealthy for a refused state-root scope entry, then healthy from the original working directory", async () => {
  const f = await fixture();
  const original = process.cwd();
  const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore);
  const entries = refuseFirstScopeEntry();
  const refused = await runner.run(context);
  assert.equal(entries.refused, 1);
  assert.equal(process.cwd(), original);
  assert.equal(refused.state, "unhealthy");
  assert.match(refused.summary, /^authority database inspection passed; span authority is unavailable \(span-stream-invalid\);/u);
  vi.restoreAllMocks();

  const observed = await runner.run(context);
  assert.equal(process.cwd(), original);
  assert.equal(observed.state, "healthy");
  assert.match(observed.summary, /and 0 span run\(s\) are reconciled \(0 deleted\)/u);
});

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const clock = manualClock(new Date(NOW));

function queuedRun(): RunRecord {
  return RunRecordSchema.parse({
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope, runId: randomUUID(), itemId: randomUUID(), traceId: "pl-120000-0001",
      priority: "interactive", dryRun: true, resolvedInstance: { ucpath: "prod" },
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, configFingerprint: CONFIG_SNAPSHOT.fingerprint,
    },
  });
}

function rootEvent(e: RunRecord["envelope"]) {
  return {
    t: "run.queued", kind: "run", ts: e.enqueuedAt, workflow: e.workflow, runId: e.runId, attempt: e.attempt,
    traceId: e.traceId, spanPath: e.traceId, itemId: e.itemId, shape: e.shape, priority: e.priority, dryRun: e.dryRun,
    actorId: "local-operator", title: "Redacted test run", descriptorVersion: e.descriptorVersion,
    contractFingerprint: e.contractFingerprint, resolvedInstance: e.resolvedInstance,
    configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId,
  };
}

function gateSpan(e: RunRecord["envelope"], ts: string, spanPath = e.traceId) {
  return { t: "gate.opened", ts, workflow: e.workflow, runId: e.runId, attempt: e.attempt, traceId: e.traceId, spanPath, gate: "approval" };
}

async function doctorOneRun(gates: (e: RunRecord["envelope"]) => readonly Readonly<Record<string, unknown>>[]) {
  const profile = await profiles.create();
  cleanups.push(() => profile.close());
  const record = queuedRun();
  const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "span-label-test" }, clock);
  try {
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    database.withAuthorityTransaction(() => {
      database.authority.runs.enqueue(record);
      const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
      for (const event of [rootEvent(record.envelope), ...gates(record.envelope)]) emitter.emit(event);
    });
  } finally { database.close(); }
  hashedLabels.length = 0;
  const report = await doctorStore({ stateRootTrustAnchor: profile.stateRoot, stateRoot: profile.stateRoot, authorityPath: profile.path,
    backupDirectory: join(profile.stateRoot, "backups", "authority"), busyTimeoutMs: 500 }, clock);
  return { report, labels: [...hashedLabels] };
}

it("formats no span source label while every event reconciles", async () => {
  const { report, labels } = await doctorOneRun(e => [gateSpan(e, NOW), gateSpan(e, NOW)]);
  assert.deepEqual(report.spanAuthority, { state: "reconciled", streamRunCount: 1, liveRunCount: 1, deleted: [] });
  assert.deepEqual(labels, []);
});

it("formats the span source label once for an event with several diagnostics", async () => {
  const early = new Date(Date.parse(NOW) - 1000).toISOString();
  const { report, labels } = await doctorOneRun(e => [gateSpan(e, NOW), gateSpan(e, early, `${e.traceId}-elsewhere` as RunRecord["envelope"]["traceId"])]);
  assert.equal(report.spanAuthority.state, "degraded");
  assert.match(JSON.stringify(report.spanAuthority), /precedes the prior run event timestamp/u);
  assert.match(JSON.stringify(report.spanAuthority), /spanPath does not match the run root spanPath/u);
  assert.equal(labels.length, 1);
});
