import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { CHILD_ONLY_WORKFLOW_MODULES, SERVER_REGISTRY } from "../../../../src/backend/app/registries/workflow-registry.js";
import { buildRunLogsWhole } from "../../../../src/backend/runs/queries/run-logs.js";
import { buildRunSection } from "../../../../src/backend/runs/queries/run-sections.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { ReadI9CheckAccounting } from "../../../../src/models/workflows/i9-check-start/read-accounting.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createI9CheckStartWorld } from "../../../support/helpers/backend/i9-check-start-world.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";

const world = createI9CheckStartWorld();
afterEach(world.cleanup);

it.each([
  { title: "authenticates both unnamed I-9 sections", options: { missingRosterRow: true, extraPages: [
    { kind: "blank", eid: "10000001" },
    { kind: "i9-section1", eid: "10000001", unnamed: true },
    { kind: "i9-section2", eid: "10000001", unnamed: true },
  ] }, outcome: "Verified", verified: "2", refused: "0", held: [
    ...pageFields("5", "Unknown", "Outside the I-9 check"),
    ...pageFields("6", "Section 1", "Unresolved identity"),
    ...pageFields("7", "Section 2", "Unresolved identity"),
    ...pageFields("3", "Section 1", "Missing roster row"),
    ...pageFields("4", "Section 2", "Missing roster row"),
  ] },
  { title: "accounts for each refused member without held pages", options: { nameSearch: "none", personMatch: "none" },
    outcome: "Refused (No UCPath match)", verified: "0", refused: "2", held: [] },
] as const)("serves accounted partial results and $title without displaying source values", async ({ options, outcome, verified, refused, held }) => {
  const fixture = await world.fixture({ singlePdf: true, ...options });
  const { database, clock, canonical, harness } = fixture;
  const files = bindFixtureLogFiles(database, harness.authority.profile);
  try {
    const signal = new AbortController().signal;
    await canonical.execute(fixture.run, signal);
    const ocrRunId = fixture.approveNext();
    const { run } = await canonical.execute(fixture.run, signal);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const { runId } = run.envelope;
    const reader = canonical.lifecycle;
    const stateRoot = harness.authority.stateRoot;
    const timeline = { ...database.authority.timelineEvents, ...files.reader };
    const descriptors = { resolve: (id: string) => (CHILD_ONLY_WORKFLOW_MODULES.find(module => module.descriptor.id === id)
      ?? SERVER_REGISTRY[id])?.descriptor };
    const projection = createOperatorProjection({ database, timeline, stateRoot, clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
    projection.ingestFromTimeline();
    const deps = createOperatorRunDetail({
      database, timeline, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors },
    });
    const section = buildRunSection(deps, runId, "logs");
    assert.ok(section.section === "logs");
    const whole = buildRunLogsWhole(deps, runId, projection.runFold(runId), run);
    const accounting = accountingRow(section.payload.rows);
    expect(accountingRow(whole.payload.rows)).toEqual(accounting);
    expect(fieldPairs(accounting)).toEqual([
      ["I-9 batch accounting", "Partial"], ["Verified members", verified], ["Refused members", refused],
      ["Member 1", `${outcome} · Document 1, page 1 (Section 1) · Document 1, page 2 (Section 2)`],
      ["Member 2", `${outcome} · Document 1, page 3 (Section 1) · Document 1, page 4 (Section 2)`],
      ...held,
    ]);
    expect(accounting.points.every(point => point.values.every(value => value.classification === "safe-diagnostic"
      && value.state === "allowed" && value.transform === "allow" && value.rawValue === undefined))).toBe(true);
    expect(accounting.points.map(point => point.values.map(value => String(value.value))))
      .toEqual(fieldPairs(accounting).map(([, value]) => [value]));
    expect(JSON.stringify(accounting)).not.toMatch(/Avery|Blair|1000000[12]|source-0\.pdf|recordId|rosterVersions|extractionId|reviewDigest|ucpathEmplId|candidateCount|employeeName/u);
    for (const child of database.authority.runs.listChildren(runId)) {
      expect(JSON.stringify(accounting)).not.toContain(child.envelope.runId);
    }

    const unavailable = buildRunSection({ ...deps, canonical: { database, descriptors, reader: {
      list: (...args) => reader.list(...args),
      read: id => id === ocrRunId ? { state: "absent", runId: ocrRunId } : reader.read(id),
    } } }, runId, "logs");
    assert.ok(unavailable.section === "logs");
    expect(fieldPairs(accountingRow(unavailable.payload.rows))).toEqual(fieldPairs(accounting).map(([label, value]) =>
      [label, label === "Section" ? "Unknown" : label?.startsWith("Member ")
        ? `${outcome} · Source page unavailable · Source page unavailable` : value]));
    const snapshotFor = projection.runLogSnapshot.bind(projection);
    const observation = vi.spyOn(projection, "runLogSnapshot").mockImplementation(id => {
      const snapshot = snapshotFor(id);
      return { ...snapshot, entries: snapshot.entries.map(entry => entry.event.t === "data.observed"
        && entry.event.taskId === ReadI9CheckAccounting.id
        ? { ...entry, event: { ...entry.event, spanPath: `${entry.event.spanPath}0` } } : entry) };
    });
    const unbound = buildRunLogsWhole(deps, runId, projection.runFold(runId), run);
    observation.mockRestore();
    expect(fieldPairs(accountingRow(unbound.payload.rows))).toEqual([["I-9 batch accounting", "Unknown"]]);
    expect(fixture.publishCalls).toEqual([]);
    expect(fixture.projections).toEqual([]);
  } finally {
    files.close();
  }
});

type Rows = ReturnType<typeof buildRunLogsWhole>["payload"]["rows"];

function accountingRow(rows: Rows) {
  const matches = (rows ?? []).filter(row => row.kind === "observed" && row.producer.taskId === ReadI9CheckAccounting.id);
  assert.equal(matches.length, 1);
  const [row] = matches;
  assert.ok(row?.kind === "observed");
  return row;
}

function fieldPairs(row: ReturnType<typeof accountingRow>) {
  return row.displayFields?.map(field => [field.label, "value" in field ? field.value : "unread"]) ?? [];
}

function pageFields(ordinal: string, section: string, reason: string) {
  return [["Document", "1"], ["Page", ordinal], ["Section", section], ["Page accounting", reason]];
}
