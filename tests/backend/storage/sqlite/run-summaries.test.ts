import { DatabaseSync } from "node:sqlite";
import { afterEach,describe,expect,it,vi } from "vitest";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { readDailyRecordsNavigation } from "../../../../src/backend/storage/sqlite/daily-records-navigation.js";
import { createRunSummaries } from "../../../../src/backend/storage/sqlite/run-summaries.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import type { z } from "zod";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";

const databases: DatabaseSync[] = [];
const rootParentage: Parameters<typeof createRunSummaries>[2] = envelopes => new Map(envelopes.map(envelope => [envelope.runId, null]));
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture() {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  databases.push(db);
  for (const migration of SQLITE_MIGRATIONS) for (const sql of migration.statements) db.exec(sql);
  const add = (index: number, at: string, { parentRunId, ...options }: { cancelRequested?: true; parentRunId?: string; lifecycle?: z.input<typeof RunRecordSchema>["lifecycle"] } = {}) => {
    const row = runRecordColumns(RunRecordSchema.parse({ ...QUEUED_RUN, ...options,
      envelope: { ...QUEUED_RUN.envelope, runId: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`, itemId: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`, enqueuedAt: at,
        ...(parentRunId === undefined ? {} : { parent: { runId: parentRunId, tracePrefix: QUEUED_RUN.envelope.traceId, edgeId: "searching" } }),
      },
      createdAt: at, updatedAt: at,
    }));
    db.prepare(`INSERT INTO runs (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    return row.id;
  };
  return { db, add, summaries: createRunSummaries(db, () => null, rootParentage) };
}

describe("native summary snapshots", () => {
  it("serves the same summaries after the run evidence table is removed", () => {
    const f = fixture();
    const runId = f.add(1, "2026-10-01T12:00:00.000Z");
    const before = f.summaries.read(7);
    expect(before.map(row => row.runId)).toEqual([runId]);

    f.db.exec("DROP TABLE run_evidence");
    expect(createRunSummaries(f.db, () => null, rootParentage).read(7)).toEqual(before);
  });

  it("derives every row without summary authority or cache tables", () => {
    const f = fixture();
    f.add(1, "2026-10-01T12:00:00.000Z");
    f.add(2, "2026-10-02T12:00:00.000Z");
    const rows = f.summaries.read(7);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.sourceGeneration === 7)).toBe(true);
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '%summar%'").all()).toEqual([]);
    expect(f.summaries.workflows()).toEqual([QUEUED_RUN.envelope.workflow]);
  });

  it("retains filtering, stable cursors and calendar navigation across the full population", () => {
    const f = fixture();
    const first = f.add(1, "2026-10-01T12:00:00.000Z");
    const second = f.add(2, "2026-10-02T12:00:00.000Z");
    f.add(3, "2026-11-01T12:00:00.000Z");
    const query = { workflow: QUEUED_RUN.envelope.workflow, limit: 1 };
    const page = f.summaries.query(3, query);
    expect(page.items.map(row => row.runId)).toEqual([first]);
    expect(page.next).toEqual({ localDay: "2026-10-01", runId: first });
    expect(f.summaries.query(3, { ...query, after: page.next ?? undefined }).items.map(row => row.runId)).toEqual([second]);
    expect(f.summaries.query(3, { ...query, status: "failed" }).items).toEqual([]);
    const calendar = f.summaries.calendar(3, { month: "2026-10", day: "2026-10-02", today: "2026-11-02" });
    expect(calendar.monthCounts).toEqual([{ day: "2026-10-01", count: 1 }, { day: "2026-10-02", count: 1 }]);
    expect(calendar.firstDay).toBe("2026-10-01");
    expect(calendar.lastDay).toBe("2026-11-01");
    expect(calendar.previousDay).toBe("2026-10-01");
    expect(calendar.nextDay).toBe("2026-11-01");
  });

  it("prepares each exercised summary statement once per connection", () => {
    const f = fixture();
    const root = f.add(1, "2026-10-01T12:00:00.000Z");
    f.add(2, "2026-10-02T12:00:00.000Z", { parentRunId: root });
    const nextRoot = f.add(3, "2026-10-03T12:00:00.000Z");
    const prepare = vi.spyOn(f.db, "prepare");
    try {
      const summaries = createRunSummaries(f.db,
        run => run.envelope.parent === undefined ? null : { nodeId: "children", state: "running" },
        envelopes => new Map(envelopes.map(envelope => [
          envelope.runId, envelope.parent === undefined ? null : { runId: envelope.parent.runId, visibility: "linked" as const },
        ])));
      const query = { workflow: QUEUED_RUN.envelope.workflow, limit: 1, topLevel: true, status: "queued" } as const;
      const read = () => {
        const first = summaries.query(3, query);
        const second = summaries.query(3, { ...query, after: first.next ?? undefined });
        const calendar = summaries.calendar(3, { month: "2026-10", day: "2026-10-02", today: "2026-10-03" });
        return { first, second, calendar, workflows: summaries.workflows(), rows: summaries.read(3) };
      };
      const cold = read();
      expect(cold.first.items.map(row => row.runId)).toEqual([root]);
      expect(cold.second.items.map(row => row.runId)).toEqual([nextRoot]);
      expect(cold.calendar.monthCounts).toContainEqual({ day: "2026-10-02", count: 1 });
      const preparedSql = prepare.mock.calls.map(([sql]) => sql);
      expect(preparedSql.length).toBeGreaterThan(0);
      expect(new Set(preparedSql).size).toBe(preparedSql.length);

      prepare.mockClear();
      expect(read()).toEqual(cold);
      expect(prepare.mock.calls).toEqual([]);
    } finally { prepare.mockRestore(); }
  });

  it("selects bounded indexed runs before decoding sources and keeps calendar independent of summary materialization", () => {
    const f = fixture();
    for (let index = 1; index <= 40; index++) f.add(index, `2026-10-${String((index % 20) + 1).padStart(2, "0")}T12:00:00.000Z`);
    const expected = createRunSummaries(f.db, () => null, rootParentage).read(9);
    const prepare = f.db.prepare.bind(f.db);
    const queries: string[] = [];
    const spy = vi.spyOn(f.db, "prepare").mockImplementation(sql => {
      queries.push(sql);
      if (/SELECT \* FROM runs ORDER BY id/u.test(sql)) throw new Error("whole-population-materialization-forbidden");
      return prepare(sql);
    });
    try {
      const first = f.summaries.query(9, { workflow: QUEUED_RUN.envelope.workflow, limit: 2 });
      expect(first.items).toEqual(expected.slice(0, 2).map(row => ({ ...row, cancelRequested: false })));
      const second = f.summaries.query(9, { workflow: QUEUED_RUN.envelope.workflow, limit: 2, after: first.next ?? undefined });
      expect(second.items).toEqual(expected.slice(2, 4).map(row => ({ ...row, cancelRequested: false })));
      expect(queries.some(sql => /FROM runs INDEXED BY runs_workflow_day_idx/u.test(sql) && /LIMIT \?/u.test(sql))).toBe(true);
      queries.splice(0);
      expect(f.summaries.calendar(9, { month: "2026-10", day: "2026-10-05", today: "2026-10-21" }).monthCounts.reduce((total, row) => total + row.count, 0)).toBe(40);
      expect(queries.every(sql => !/SELECT \*/u.test(sql))).toBe(true);
      expect(queries.every(sql => !/run_search/u.test(sql))).toBe(true);
      expect(() => f.summaries.read(9)).toThrow("whole-population-materialization-forbidden");
    } finally { spy.mockRestore(); }
  });

  it("refuses ambiguous current failure sources and scalar corruption instead of selecting a last row",()=>{
    const f=fixture();const runId=f.add(1,"2026-10-01T12:00:00.000Z");
    const addFailure=(index:number,physicalCode?:string)=>{
      const failure=FailureRecordSchema.parse({failureId:`30000000-0000-4000-8000-${String(index).padStart(12,"0")}`,
        fingerprint:"a".repeat(64),runId,traceId:QUEUED_RUN.envelope.traceId,attempt:1,workflowId:QUEUED_RUN.envelope.workflow,
        code:"SUBJECT_MISMATCH",summary:"Offline identity mismatch",transient:false,writeState:"not-attempted",
        causeChain:[{code:"SUBJECT_MISMATCH",summary:"Offline identity mismatch",role:"primary",transient:false}],
        remediation:[{kind:"operator-action",message:"Review the offline evidence"}],occurredAt:"2026-10-01T12:00:00.000Z"});
      f.db.prepare("INSERT INTO run_failures(id,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at) VALUES(?,?,?,?,?,?,1,?)")
        .run(failure.failureId,runId,failure.fingerprint,physicalCode ?? failure.code,canonicalJsonStringify(failure),'{"status":"unresolved","version":1}',failure.occurredAt);
    };
    addFailure(1);addFailure(2);expect(()=>f.summaries.read(1)).toThrow("summary-source-ambiguous");
    const other=fixture();const otherRun=other.add(2,"2026-10-01T12:00:00.000Z");
    const failure=FailureRecordSchema.parse({failureId:"30000000-0000-4000-8000-000000000003",fingerprint:"b".repeat(64),runId:otherRun,
      traceId:QUEUED_RUN.envelope.traceId,attempt:1,workflowId:QUEUED_RUN.envelope.workflow,code:"SUBJECT_MISMATCH",summary:"Offline mismatch",transient:false,
      writeState:"not-attempted",causeChain:[{code:"SUBJECT_MISMATCH",summary:"Offline mismatch",role:"primary",transient:false}],
      remediation:[{kind:"operator-action",message:"Review offline evidence"}],occurredAt:"2026-10-01T12:00:00.000Z"});
    other.db.prepare("INSERT INTO run_failures(id,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at) VALUES(?,?,?,?,?,?,1,?)")
      .run(failure.failureId,otherRun,failure.fingerprint,"corrupt",canonicalJsonStringify(failure),'{"status":"unresolved","version":1}',failure.occurredAt);
    expect(()=>other.summaries.read(1)).toThrow(/row-code-mismatch/u);
  });

  it("serves the stored failure resolution on the summary row", () => {
    const f = fixture(); const runId = f.add(1, "2026-10-01T12:00:00.000Z");
    const failure = FailureRecordSchema.parse({ failureId: "30000000-0000-4000-8000-000000000004", fingerprint: "c".repeat(64), runId,
      traceId: QUEUED_RUN.envelope.traceId, attempt: 1, workflowId: QUEUED_RUN.envelope.workflow, code: "SUBJECT_MISMATCH", summary: "Offline mismatch", transient: false,
      writeState: "not-attempted", causeChain: [{ code: "SUBJECT_MISMATCH", summary: "Offline mismatch", role: "primary", transient: false }],
      remediation: [{ kind: "operator-action", message: "Review offline evidence" }], occurredAt: "2026-10-01T12:00:00.000Z" });
    f.db.prepare("INSERT INTO run_failures(id,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at) VALUES(?,?,?,?,?,?,1,?)")
      .run(failure.failureId, runId, failure.fingerprint, failure.code, canonicalJsonStringify(failure), '{"status":"resolved","version":1,"by":"local-operator","at":"2026-10-01T12:00:00.000Z"}', failure.occurredAt);
    expect(f.summaries.read(1).map(summary => summary.resolution)).toEqual([{ status: "resolved", version: 1, by: "local-operator", at: "2026-10-01T12:00:00.000Z" }]);
  });

  it("rejects a source whose physical run scalar disagrees with its JSON", () => {
    const f = fixture();
    const row = { ...runRecordColumns(RunRecordSchema.parse(QUEUED_RUN)), trace_id: "corrupt" };
    f.db.prepare(`INSERT INTO runs (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    expect(() => f.summaries.read(1)).toThrow(/trace_id/u);
  });

  it("filters authenticated waiting states before pagination without skipping matching rows", () => {
    const f = fixture();
    const ids = Array.from({ length: 12 }, (_, index) => f.add(index + 1, "2026-10-01T12:00:00.000Z"));
    const running = new Set([ids[3], ids[8], ids[11]]), blocked = new Set([ids[1], ids[9]]);
    const summaries = createRunSummaries(f.db, run => running.has(run.envelope.runId) ? { nodeId: "children", state: "running" }
      : blocked.has(run.envelope.runId) ? { nodeId: "children", state: "blocked" } : null, rootParentage);
    const query = { workflow: QUEUED_RUN.envelope.workflow, status: "running", limit: 2 } as const;
    const first = summaries.query(1, query);
    expect(first.items.map(row => row.runId)).toEqual([ids[3], ids[8]]);
    const second = summaries.query(1, { ...query, after: first.next ?? undefined });
    expect(second.items.map(row => row.runId)).toEqual([ids[11]]);
    expect(second.next).toBeNull();
    expect(summaries.query(1, { ...query, status: "blocked" }).items.map(row => row.runId)).toEqual([ids[1], ids[9]]);
    expect(summaries.query(1, { ...query, status: "queued", limit: 20 }).items.map(row => row.runId))
      .toEqual(ids.filter(id => !running.has(id) && !blocked.has(id)));
  });

  it("returns terminal interruptions from the interrupted filter and keeps parked writes on blocked", () => {
    const f = fixture();
    const interrupted = f.add(1, "2026-10-01T12:00:00.000Z", {
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: "2026-10-01T12:05:00.000Z" },
    });
    const parked = f.add(2, "2026-10-01T12:00:00.000Z", {
      lifecycle: {
        state: "parked-write", writeIntentId: "30000000-0000-4000-8000-000000000002", intentGeneration: 1,
        parkedAt: "2026-10-01T12:05:00.000Z", code: "unknown", message: "The save could not be confirmed.",
      },
    });
    const query = { workflow: QUEUED_RUN.envelope.workflow, limit: 10 };
    expect(f.summaries.query(1, { ...query, status: "interrupted" }).items.map(row => row.runId)).toEqual([interrupted]);
    expect(f.summaries.query(1, { ...query, status: "blocked" }).items.map(row => row.runId)).toEqual([parked]);
  });
});

it("counts 5,001 source runs alongside delegated work on its own leap day", () => {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, workflow TEXT, local_day TEXT, parent_id TEXT, trace_id TEXT, envelope_json TEXT);
    CREATE INDEX runs_day_idx ON runs(local_day,workflow,id);
    WITH RECURSIVE seed(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seed WHERE n<5001)
    INSERT INTO runs SELECT 'bulk-'||n,'separations','2024-02-02',NULL,'bulk','{}' FROM seed;
    INSERT INTO runs VALUES
      ('batch','emergency-contact','2024-02-28',NULL,'batch-trace','{"shape":"operation"}'),
      ('member','emergency-contact-member','2024-02-29','batch','member-trace','{"parent":{"tracePrefix":"batch-trace","edgeId":"approved-records"}}'),
      ('filing','onbase','2024-02-29','member','filing-trace','{"parent":{"tracePrefix":"member-trace","edgeId":"onbase-filing"}}'),
      ('unrelated','person-lookup','2024-02-29','batch','lookup','{"parent":{"tracePrefix":"batch-trace","edgeId":"lookup"}}'),
      ('later','onbase','2024-03-01',NULL,'later','{}');
  `);
  const connection = {
    authorityReadSnapshot: <T>(read: () => T) => read(),
    validateSources: () => undefined,
    prepare: db.prepare.bind(db),
    runIndex: () => "INDEXED BY runs_day_idx",
  };
  const result = readDailyRecordsNavigation(connection, { month: "2024-02", today: "2024-03-02",
    edges: [
      { owner: "emergency-contact", member: "emergency-contact-member", edge: "approved-records", group: "emergency-contact" },
      { owner: "emergency-contact-member", member: "onbase", edge: "onbase-filing", group: "emergency-contact" },
    ] });
  expect(result).toEqual({
    counts: [
      { workflowId: "emergency-contact", day: "2024-02-28", records: 1 },
      { workflowId: "emergency-contact", day: "2024-02-29", records: 2 },
      { workflowId: "separations", day: "2024-02-02", records: 5_001 },
    ],
    coverage: { firstDay: "2024-02-02", lastDay: "2024-03-01" },
  });
});

it("finds Calendar root boundaries with indexed seeks through today", () => {
  const f = fixture();
  const root = f.add(1, "2026-10-02T12:00:00.000Z");
  f.add(2, "2026-10-01T12:00:00.000Z", { parentRunId: root });
  f.add(3, "2026-10-04T12:00:00.000Z");
  f.add(4, "2026-10-06T12:00:00.000Z");
  const prepare = vi.spyOn(f.db, "prepare");
  const calendar = f.summaries.calendar(3, { month: "2026-10", day: "2026-10-03", today: "2026-10-05" });
  expect(calendar).toMatchObject({ firstDay: "2026-10-02", lastDay: "2026-10-04",
    previousDay: "2026-10-02", nextDay: "2026-10-04" });
  const seeks = prepare.mock.calls.map(([sql]) => sql)
    .filter(sql => /runs_day_idx/u.test(sql) && /ORDER BY local_day (ASC|DESC) LIMIT 1/u.test(sql));
  expect(seeks).toHaveLength(4);
});
