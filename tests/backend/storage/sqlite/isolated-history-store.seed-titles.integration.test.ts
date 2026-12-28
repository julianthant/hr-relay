import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { everydayHistory } from "../../../../scripts/seeds/everyday.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { DESCRIPTORS, descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { historyArchivePath, writeCopyHistorySeed, type CopyHistorySeed } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../src/models/dashboard/projection.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { SeparationsInput } from "../../../../src/workflows/separations/workflow.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const NOW = new Date("2026-11-24T20:00:00.000Z");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("persists static sample workflow titles across states and serves them in Queue snapshots and replacements without changing events or private precedence", async () => {
  const clock = manualClock(NOW);
  const fixture = await openBoundDatabaseFixture("copy-seed-titles", clock);
  cleanups.push(() => fixture.close());
  const binding = fixture.profile.admission.profileBinding;
  mkdirSync(join(fixture.stateRoot, "files"), { recursive: true, mode: 0o700 });
  const original = everydayHistory(NOW, binding.profileId);
  const seed: CopyHistorySeed = { ...original, build(existing) {
    const plan = original.build(existing);
    return { ...plan, runs: plan.runs.map(row => row.run.envelope.workflow === "separations" && row.run.lifecycle.state === "terminal"
      ? { ...row, run: { ...row.run, input: { ...row.run.input, parsed: { ...row.run.input.parsed, protectedBindings: [...row.run.input.parsed.protectedBindings, {
        kind: "test-data-local" as const, inputPath: "documentNumber" as const,
        name: "separationsKualiFinalizationCanaryDocumentNumber" as const, sourceId: row.run.envelope.runId,
      }] } } } } : row) };
  } };
  const population = seed.build([]);
  expect([...new Set(population.runs.map(row => row.run.envelope.workflow))].sort()).toEqual([
    "emergency-contact", "i9-check-start", "oath-signature", "oath-upload", "onbase-lookup", "onboarding",
    "person-lookup", "separations", "ucpath-check", "ucpath-transaction-lookup", "work-study",
  ]);
  const path = historyArchivePath(fixture.stateRoot);
  using local = new DatabaseSync(fixture.path, { readOnly: true });
  writePrivateStage(path, new Uint8Array());
  writeCopyHistorySeed(local, path, binding, false, seed);
  const history = fixture.database.history.dashboardHistory();
  const resolve = (id: string) => DESCRIPTORS.find(descriptor => descriptor.id === id);
  const service = new RunRecordService({ database: history, clock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("sample title read attempted a write"); }, resolveDescriptor: resolve });
  const reader = { read: service.read.bind(service), list: service.list.bind(service),
    withRunTreeSnapshot: service.withRunTreeSnapshot.bind(service),
    summaries: { ...composeQueueSummaries(history), activity: () => { throw new Error("unexpected Activity read"); } } };
  const projection = createOperatorProjection({ database: history, reader, clock, stateRoot: fixture.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)),
    ledger: createTransactionHistory(history.authority), descriptors: { resolve } });
  const states = new Set<string>();
  for (const { run, events } of population.runs) {
    const id = run.envelope.runId;
    const descriptor = resolve(run.envelope.workflow);
    expect(descriptor).toBeDefined();
    expect(history.authority.runStateFacts.admission(id)?.title).toBe(descriptor?.label);
    const stored = history.authority.timelineEvents.page({ runId: id, spanTypes: ["run.queued"] })
      .flatMap(record => record.payload.kind === "span" ? [record.payload.event] : []);
    expect(stored.find(event => event.t === "run.queued")).toEqual(events.find(event => event.t === "run.queued"));
    expect(stored.find(event => event.t === "run.queued")?.title).toBe("Run queued");
    expect(fixture.database.authority.runs.get(id)).toBeUndefined();
    if (run.envelope.workflow !== "separations") continue;
    states.add(run.lifecycle.state);
    expect(run.input.parsed.protectedBindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName" }),
    ]));
    expect(history.authority.runs.get(id)?.input).toEqual(run.input);
    const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
    const surface = projection.buildDashboardDayWire(day).queueSurfaces.find(row => row.runId === id);
    expect(surface?.title).toBe("Separations");
    if (run.input.parsed.protectedBindings?.length) {
      expect(surface?.displayName.state).toBe("absent");
      const input = SeparationsInput.parse(run.input.parsed.value);
      expect(JSON.stringify(surface)).not.toContain(input.timekeeperName);
      expect(JSON.stringify(surface)).not.toContain(input.timekeeperInitials);
      expect(JSON.stringify(surface)).not.toContain(run.displayName);
      expect(JSON.stringify(surface)).not.toContain(SeparationsInput.parse(run.input.parsed.value).documentNumber);
    } else expect(surface?.displayName).toEqual({ state: "present", value: run.displayName });
    expect(projection.queueSurface(id)).toEqual(surface);
    if (surface === undefined) throw new Error("sample Queue row missing");
    if (run.sessionId !== undefined) continue;
    projection.recordPublishedDay(day, [surface]);
    const replacements: unknown[] = [];
    const stop = projection.onChange(change => {
      if (change.kind === "patch" && change.patch.operation === "replace-queue-surface") replacements.push(change.patch.replacement);
    });
    projection.refreshRun(id);
    stop();
    expect(replacements).toContainEqual(surface);
  }
  expect([...states]).toEqual(expect.arrayContaining(["queued", "running", "parked-gate", "terminal"]));
  const { lookup, protectedRun } = assertSampleDisplayNames();
  const unavailable = createOperatorProjection({ database: history, reader, clock, stateRoot: fixture.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: descriptorSetHash([]), ledger: createTransactionHistory(history.authority),
    descriptors: { resolve: () => undefined } });
  expect(unavailable.queueSurface(lookup.run.envelope.runId)?.title).toBe("Synthetic Penny");
  const unavailableProtected = unavailable.queueSurface(protectedRun.run.envelope.runId);
  assertUnavailableSamplePrivacy();

  function assertSampleDisplayNames() {
    const lookup = population.runs.find(row => row.run.envelope.workflow === "person-lookup"
      && row.run.lifecycle.state === "queued" && row.run.pause === undefined);
    if (lookup === undefined) throw new Error("sample lookup missing");
    expect(lookup.run.input.parsed.protectedBindings).toEqual([]);
    expect(lookup.run.displayName).toBe("Synthetic Penny");
    const storedLookup = history.authority.runs.get(lookup.run.envelope.runId);
    expect(storedLookup?.input.parsed.protectedBindings).toEqual([]);
    expect(storedLookup?.displayName).toBe(lookup.run.displayName);
    expect(projection.queueSurface(lookup.run.envelope.runId)?.displayName).toEqual({ state: "present", value: lookup.run.displayName });
    expect(projection.queueSurface(lookup.run.envelope.runId)?.title).toBe("Synthetic Penny");
    const protectedRun = population.runs.find(row => row.run.envelope.workflow === "separations"
      && row.run.lifecycle.state === "terminal" && row.run.input.parsed.protectedBindings.some(binding => binding.inputPath === "documentNumber"));
    if (protectedRun === undefined) throw new Error("protected sample missing");
    expect(protectedRun.run.input.parsed.protectedBindings).toEqual([
      expect.objectContaining({ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName" }),
      { kind: "test-data-local", inputPath: "documentNumber", name: "separationsKualiFinalizationCanaryDocumentNumber",
        sourceId: protectedRun.run.envelope.runId },
    ]);
    const storedProtectedRun = history.authority.runs.get(protectedRun.run.envelope.runId);
    expect(storedProtectedRun?.input.parsed.protectedBindings).toEqual(protectedRun.run.input.parsed.protectedBindings);
    expect(storedProtectedRun?.displayName).toBeDefined();
    expect(storedProtectedRun?.displayName).toBe(protectedRun.run.displayName);
    expect(projection.queueSurface(protectedRun.run.envelope.runId)?.displayName.state).toBe("absent");
    expect(projection.queueSurface(protectedRun.run.envelope.runId)?.title).toBe("Separations");
    return { lookup, protectedRun };
  }

  function assertUnavailableSamplePrivacy() {
    expect(unavailableProtected?.title).toBe(UNAVAILABLE_WORKFLOW_LABEL);
    expect(unavailableProtected?.displayName.state).toBe("absent");
    const protectedInput = SeparationsInput.parse(protectedRun.run.input.parsed.value);
    for (const value of [protectedInput.documentNumber, protectedInput.timekeeperName, protectedInput.timekeeperInitials, protectedRun.run.displayName]) {
      expect(JSON.stringify(unavailableProtected)).not.toContain(value);
    }
  }
}, 120_000);

it.each(["id", "version", "contractFingerprint"] as const)("refuses a sample descriptor with a foreign %s before admitting its title", async field => {
  const fixture = await openBoundDatabaseFixture("copy-seed-title-identity", manualClock(NOW));
  cleanups.push(() => fixture.close());
  const binding = fixture.profile.admission.profileBinding;
  mkdirSync(join(fixture.stateRoot, "files"), { recursive: true, mode: 0o700 });
  const history = everydayHistory(NOW, binding.profileId);
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "separations");
  if (descriptor === undefined) throw new Error("sample descriptor missing");
  const seed: CopyHistorySeed = { fromDay: history.fromDay, build(existing) {
    const plan = history.build(existing);
    return { ...plan, runs: plan.runs.map(row => row.run.envelope.workflow === "separations"
      ? { ...row, workflow: descriptor, run: RunRecordSchema.parse({ ...row.run, envelope: { ...row.run.envelope,
      ...(field === "id" ? { workflow: "person-lookup" } : field === "version" ? { descriptorVersion: descriptor.version + 1 } : { contractFingerprint: "f".repeat(64) }),
    } }) } : row) };
  } };
  using local = new DatabaseSync(fixture.path, { readOnly: true });
  const path = join(fixture.stateRoot, "files", "foreign-title.sqlite");
  expect(() => writeCopyHistorySeed(local, path, binding, false, seed)).toThrow("copy-seed-workflow-identity-mismatch");
});
