import { installCurrentWorkbookTables } from "../../../support/fixtures/storage/workbook-library-layout.js";
import { HISTORICAL_WORKBOOK_SCHEMA_HASHES } from "../../../../src/models/dashboard/workbooks-historical.js";
import { bindFixtureLogQueue } from "../../../support/helpers/storage/captured-logs.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createWorkbookLibraryRepository, validateWorkbookLibrary } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { hasOnlyInitialWorkbookType } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { createWorkbookLibraryService, verifyCurrentWorkbookReference } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { readRetainedWorkbookReference } from "../../../../src/backend/workbooks/carried-run-references.js";
import { bindRunWorkbookReference, parseRunWorkbookReference } from "../../../../src/models/dashboard/workbooks.js";
import { decodeWorkbookReference } from "../../../../src/models/processing/workbooks/read-reference.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { buildRunWorkbookSection, createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { CrmDocDownloadCanonicalInput, CrmDocDownloadInput } from "../../../../src/models/workflows/crm-doc-download/input.js";
import { ReadCrmDocumentRows } from "../../../../src/models/workflows/crm-doc-download/read-document-rows.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../../src/models/workflows/onboarding/roster.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { CONFIG_SNAPSHOT, HASH_B, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testAdmittedWorker, testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { randomUUID } from "node:crypto";

const savedAt = "2026-10-12T00:00:00.000Z";

function workbookFixture(database: DatabaseSync, cache = false) {
  installCurrentWorkbookTables(database);
  const repository = createWorkbookLibraryRepository({ database, mutate: work => work().result, read: work => work(),
    ...(cache ? { changeKey: () => ({ authorityGeneration: 1, dataVersion: 1,
      totalChanges: Number(database.prepare("SELECT total_changes() AS count").get()?.count) }) } : {}),
  });
  const clock = manualClock(new Date(savedAt));
  const service = createWorkbookLibraryService({ repository, clock, sync: unexpectedWorkbookSync });
  const first = service.create({ name: "Roster.xlsx", themes: [], hasFormulas: false, sheets: [{
    id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
    columnBindings: ["email", "fullName"].map((fieldId, sourceColumn) => ({
      id: fieldId, sourceColumn, sourceHeader: fieldId, fieldId, basis: "manual",
    })),
    rows: [
      { id: "header", cells: [{ value: "email" }, { value: "Name" }] },
      { id: "first", cells: [{ value: "LEFT@example.test" }, { value: "Fixture Person" }] },
      { id: "second", cells: [{ value: "other@example.test" }, { value: "Other Person" }] },
    ],
  }] });
  repository.putType({ id: "roster", name: "Roster", keyFieldId: "email", fields: ["email", "fullName"], defaultWorkbookId: null });
  service.operatorOperation(first.libraryId, "assign-roster", { kind: "metadata", expectedVersion: 1,
    metadata: { typeId: "roster", sharePoint: null } });
  return { repository, service, id: first.libraryId };
}

it("keeps decoded rows within their stored-size budget inside and across change keys", () => {
  using database = new DatabaseSync(":memory:");
  installCurrentWorkbookTables(database);
  let generation = 1;
  const open = (decodedCacheCharacters?: number) => createWorkbookLibraryRepository({ database, mutate: work => work().result, read: work => work(),
    changeKey: () => ({ authorityGeneration: generation, dataVersion: 1, totalChanges: 0 }), decodedCacheCharacters });
  const service = createWorkbookLibraryService({ repository: open(), clock: manualClock(new Date(savedAt)), sync: unexpectedWorkbookSync });
  const [first, second] = ["First.xlsx", "Other.xlsx"].map(name => service.create({ name, themes: [], hasFormulas: false,
    sheets: [{ id: "people", name: "People", width: 1, hidden: [], headerRow: 1, rows: [{ id: "header", cells: [{ value: "x".repeat(16 * 1024) }] }] }] }).libraryId);
  const largest = Number(database.prepare(`SELECT max(length(r.payload_json)+length(p.payload_json)) AS size FROM workbook_library r
    JOIN workbook_payloads p ON p.digest=json_extract(r.payload_json,'$.workbookDigest')`).get()?.size);
  const rereadFirst = (repository: ReturnType<typeof open>) => {
    const before = [repository.read(first)];
    generation++;
    repository.read(second);
    generation++;
    return { before, after: [repository.read(first)] };
  };
  const roomy = rereadFirst(open(4 * largest));
  roomy.after.forEach((value, index) => expect(value).toBe(roomy.before[index]));
  const tight = rereadFirst(open(Math.floor(1.5 * largest)));
  tight.after.forEach((value, index) => { expect(value).not.toBe(tight.before[index]); expect(value).toEqual(tight.before[index]); });

  const sameGeneration = open(Math.floor(1.5 * largest));
  const [evicted, retained] = sameGeneration.list();
  expect(sameGeneration.read(retained.libraryId)).toBe(retained);
  const reread = sameGeneration.read(evicted.libraryId);
  expect(reread).not.toBe(evicted);
  expect(reread).toEqual(evicted);
});

it("inspects current workbooks without collecting the library rows at once", () => {
  using database = new DatabaseSync(":memory:");
  workbookFixture(database);
  const all = vi.spyOn(StatementSync.prototype, "all");
  database.exec("BEGIN");
  try {
    expect(validateWorkbookLibrary(database)).toBeGreaterThan(0);
    expect(all.mock.contexts.some(statement => statement instanceof StatementSync
      && /\bFROM workbook_library\b/u.test(statement.sourceSQL))).toBe(false);
  } finally {
    database.exec("ROLLBACK");
    all.mockRestore();
  }
});

it("retains recorded key matches while authenticating the values against the current sheet", () => {
  using database = new DatabaseSync(":memory:");
  const { id, repository, service } = workbookFixture(database);
  const request = { typeId: "roster", libraryId: id, keys: ["LEFT@example.test"], fields: ["email", "fullName"] };
  const snapshot = structuredClone(service.snapshot({ ...request, kind: 'selected-source', mode: 'keys', sheetId: 'people', expectedVersion: service.read(id).version, keyFieldId: 'email', writableFields: [] }));
  const storedKey = "left@example.test";
  snapshot.rows[0].key = storedKey;
  const storedRequest = { ...request, keys: [storedKey], sheetId: "people", expectedVersion: snapshot.version };
  const command = { typeId: "roster", keys: [storedKey, "other@example.test"] };
  const bound = bindRunWorkbookReference(storedRequest, snapshot);
  const read = readRetainedWorkbookReference(repository, bound, command);
  expect(decodeWorkbookReference(read.reference).snapshot.rows).toEqual([
    { key: storedKey, state: "matched", matches: [{ sheetId: "people", rowId: "first", values: { email: "LEFT@example.test", fullName: "Fixture Person" } }] },
    { key: "other@example.test", state: "matched", matches: [{ sheetId: "people", rowId: "second", values: { email: "other@example.test", fullName: "Other Person" } }] },
  ]);

  snapshot.rows[0].matches[0].values.fullName = "Changed Person";
  const changed = bindRunWorkbookReference(storedRequest, snapshot);
  expect(() => readRetainedWorkbookReference(repository, changed, command)).toThrow(expect.objectContaining({ code: "WORKBOOK_STORAGE_CORRUPT" }));
});

it("scans a retained worksheet linearly across a batch of late keys", () => {
  using database = new DatabaseSync(":memory:");
  const { id, repository, service } = workbookFixture(database);
  const keys = Array.from({ length: 64 }, (_, index) => `fixture-${index}@example.test`);
  const workbook = structuredClone(service.read(id).workbook);
  workbook.sheets[0].rows.push(...keys.map((key, index) => ({ id: `row-${index}`, cells: [{ value: key }, { value: `Fixture ${index}` }] })));
  workbook.sheets[0].rows.push({ id: "duplicate", cells: [{ value: keys[0] }, { value: "Duplicate" }] });
  const saved = service.save(id, 2, workbook);
  const request = { typeId: "roster", libraryId: id, keys: [], fields: ["email", "fullName"] };
  const bound = bindRunWorkbookReference({ ...request, sheetId: "people", expectedVersion: saved.version }, service.snapshot({ ...request, kind: 'selected-source', mode: 'keys', sheetId: 'people', expectedVersion: service.read(id).version, keyFieldId: 'email', writableFields: [] }));
  const selected = saved, sheet = selected.workbook.sheets[0];
  let rowReads = 0;
  const rows = new Proxy(sheet.rows, { get(array, key): unknown {
    if (typeof key === "string" && /^\d+$/u.test(key)) rowReads++;
    return Reflect.get(array, key);
  } });
  const readVersion = vi.spyOn(repository, "read").mockReturnValue({ ...selected, workbook: { ...selected.workbook, sheets: [{ ...sheet, rows }] } });
  try {
    const read = readRetainedWorkbookReference(repository, bound, { typeId: "roster", keys });
    expect(decodeWorkbookReference(read.reference).snapshot.rows.map(row => row.matches[0]?.rowId))
      .toEqual(keys.map((_, index) => `row-${index}`));
    expect(rowReads).toBeLessThanOrEqual(2 * rows.length);
    rowReads = 0;
    const { matchesFor } = verifyCurrentWorkbookReference(repository, parseRunWorkbookReference(bound), "retained");
    expect(matchesFor(keys[0]).map(({ row, rowNumber }) => [row.id, rowNumber])).toEqual([["row-0", 4], ["duplicate", 68]]);
    expect(rowReads).toBeLessThanOrEqual(rows.length);
  } finally { readVersion.mockRestore(); }
});

it("checks duplicate person matches in physical row order with one worksheet scan", async () => {
  const clock = manualClock(new Date(NOW));
  const f = await openBoundDatabaseFixture("retained-workbook-person-check", clock);
  bindFixtureLogQueue(f.database);
  try {
    const { authority } = f.database, repository = authority.workbooks;
    const runtimeConfig = authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const library = createWorkbookLibraryService({ repository, clock, sync: unexpectedWorkbookSync });
    const eid = "10800000", name = "Target Fixture", typeId = "reference-check";
    const { libraryId } = library.create({ name: "People.xlsx", themes: [], hasFormulas: false,
      sheets: [{ id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
        columnBindings: ["eid", "fullName"].map((fieldId, sourceColumn) => ({ id: fieldId, fieldId, sourceColumn, sourceHeader: fieldId, basis: "manual" })),
        rows: [{ id: "header", cells: [{ value: "Employee ID" }, { value: "Name" }] },
          ...Array.from({ length: 64 }, (_, index) => ({ id: `row-${index}`, cells: [{ value: eid }, { value: index === 63 ? name : "Other Person" }] }))],
      }],
    });
    const request = { typeId, libraryId, sheetId: "people", expectedVersion: 1, keys: [], fields: ["eid"] };
    const snapshot = library.snapshot({ ...request, kind: "selected-source", mode: "keys", sheetId: "people", expectedVersion: 1, keyFieldId: "eid", writableFields: [] });
    const queued = RunRecordSchema.parse({ ...QUEUED_RUN, input: { ...QUEUED_RUN.input, workbookReferences: [bindRunWorkbookReference(request, snapshot)] } });
    authority.runs.enqueue(queued);
    const workflow = queued.envelope.workflow;
    const { workerId } = testAdmittedWorker(f.database, clock, { path: f.path, workflow, poolIndex: 1, browserSystems: [] });
    const lifecycle = testRunService(f.database, clock);
    const claimed = lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId, runtimeConfig: {
      generation: runtimeConfig.generation, settingsRevision: runtimeConfig.settingsRevision,
      settingsFingerprint: runtimeConfig.settingsFingerprint, configFingerprint: runtimeConfig.configFingerprint,
    } });
    if (claimed.state !== "applied") throw new Error("fixture claim refused");
    const runId = queued.envelope.runId, claim = { workerId, claimGeneration: claimed.run.claimGeneration };
    for (const state of ["validating", "running"] as const) {
      expect(lifecycle.workerTransition({ commandId: randomUUID(), runId, claim,
        lifecycle: { state, workerId, claimedAt: NOW, heartbeatAt: NOW } }).state).toBe("applied");
    }
    const running = authority.runs.get(runId);
    if (running === undefined) throw new Error("fixture running record missing");
    const selected = library.read(libraryId), sheet = selected.workbook.sheets[0];
    let rowReads = 0;
    const rows = new Proxy(sheet.rows, { get(array, key): unknown {
      if (typeof key === "string" && /^\d+$/u.test(key)) rowReads++;
      return Reflect.get(array, key);
    } });
    const readVersion = vi.spyOn(repository, "read").mockReturnValue({ ...selected, workbook: { ...selected.workbook, sheets: [{ ...sheet, rows }] } });
    try {
      const result = createRunWorkbookService({ database: f.database, clock }).readReferenceFields(running, { typeId, key: eid, columns: ["fullName"] });
      expect(result.state).toBe("read-fields");
      expect(result.sheets.map(({ sheet, rows: found }) => [sheet, found])).toEqual([["People",
        Array.from({ length: 64 }, (_, index) => ({ row: index + 2, values: [{ field: "fullName", value: index === 63 ? name : "Other Person" }] })),
      ]]);
      expect(rowReads).toBeLessThanOrEqual(rows.length);
    } finally {
      readVersion.mockRestore();
      expect(lifecycle.requeue({ commandId: randomUUID(), runId, expectedVersion: running.version, claim, cause: "recovery" }).state).toBe("applied");
    }
  } finally { await f.close(); }
});

it("reuses selected workbook compatibility metadata until its catalogue changes", () => {
  using database = new DatabaseSync(":memory:");
  const { id, repository, service } = workbookFixture(database, true);
  const readVersion = vi.spyOn(repository, "read");
  try {
    const before = service.compatibility([]);
    expect(service.compatibility([])).toEqual(before);
    expect(readVersion).toHaveBeenCalledTimes(1);

    const editable = structuredClone(service.read(id).workbook);
    delete editable.sheets[0].columnBindings;
    const saved = service.save(id, 2, editable);
    expect(service.compatibility([]).libraries).toEqual([{ libraryId: id, version: saved.version,
      sheets: [{ sheetId: "people", sheetName: "People", mappings: [], workflows: [] }] }]);
    expect(readVersion).toHaveBeenCalledTimes(4);
  } finally { readVersion.mockRestore(); }
});

it("reads a terminal CRM workbook checkpoint produced by an earlier implementation", async () => {
  const clock = manualClock(new Date(NOW));
  const f = await openBoundDatabaseFixture("retained-workbook-checkpoint", clock);
  try {
    const { authority } = f.database;
    authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const library = createWorkbookLibraryService({ repository: authority.workbooks, clock, sync: unexpectedWorkbookSync });
    const { libraryId } = library.create({ name: "Roster.xlsx", themes: [], hasFormulas: false,
      sheets: [{ id: "people", name: "People", width: 1, hidden: [], headerRow: 1,
        columnBindings: [{ id: "email", fieldId: "email", sourceColumn: 0, sourceHeader: "Email", basis: "manual" }],
        rows: [{ id: "header", cells: [{ value: "Email" }] }] }] });
    const request = { typeId: ONBOARDING_ROSTER_TYPE_ID, libraryId, versionId: "original", keys: [], fields: ["email"] };
    const current = library.snapshot({ typeId: request.typeId, libraryId, keys: request.keys, fields: request.fields, kind: "selected-source", mode: "keys", sheetId: "people", expectedVersion: 1, keyFieldId: "email", writableFields: [] });
    const snapshot = { ...current, versionId: "original", versionName: "Original version" };
    const bound = { schemaHash: HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedKeyed, value: { request, snapshot } };
    const referenceDigest = sha256Hex(canonicalJsonStringify(bound));
    const { people: [person] } = ReadCrmDocumentRows.example;
    const value = ReadCrmDocumentRows.output.parse({ referenceDigest, sourceDigests: [referenceDigest], state: "resolve-required",
      people: [{ ...person, resolution: { state: "resolve-required", reason: "row-missing", candidates: [] } }],
    });
    const raw = { people: person.subject.value };
    const queued = RunRecordSchema.parse({ ...QUEUED_RUN, claimGeneration: 1,
      envelope: { ...QUEUED_RUN.envelope, workflow: "crm-doc-download", traceId: "crm-170000-2222" },
      input: { ...QUEUED_RUN.input, raw, parsed: { schemaHash: deriveSchemaHash(CrmDocDownloadCanonicalInput, "output"), protectedBindings: [],
        value: CrmDocDownloadInput.parse(raw) }, workbookReferences: [bound] },
    });
    authority.runs.enqueue(queued);
    const transition = testRunService(f.database, clock).transition({ commandId: randomUUID(), runId: queued.envelope.runId,
      expectedVersion: queued.version, lifecycle: { state: "terminal", outcome: "discarded", endedAt: NOW } });
    if (transition.state !== "applied") throw new Error("fixture terminal transition refused");
    authority.runCheckpoints.insert({ workflowId: queued.envelope.workflow, itemId: queued.envelope.itemId,
      nodeId: "document-rows", attempt: queued.envelope.attempt, claimGeneration: 1, runId: queued.envelope.runId,
      output: { schemaHash: deriveSchemaHash(ReadCrmDocumentRows.output, "output"), value }, descriptorVersion: queued.envelope.descriptorVersion,
      contractFingerprint: queued.envelope.contractFingerprint, implFingerprint: HASH_B, provenance: [], writtenAt: NOW,
    });
    expect(() => buildRunWorkbookSection(authority, queued)).toThrow(expect.objectContaining({ code: "WORKBOOK_STORAGE_CORRUPT" }));
    expect(buildRunWorkbookSection(authority, transition.run).referenceChoices).toMatchObject([{
      libraryId, referenceDigest, key: person.subject.value, reason: "row-missing",
      resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] },
    }]);
  } finally { await f.close(); }
});

it("adds workbook storage to the baseline without changing existing schema or records, and persists after reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-workbook-")), path = join(root, "authority.sqlite");
  let database = new DatabaseSync(path);
  try {
    for (const statement of SQLITE_MIGRATIONS[0].statements) database.exec(statement);
    database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_state) VALUES(1,1,17,?,'unbuilt')").run("2026-10-12T00:00:00.000Z");
    const existingSchema = database.prepare("SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();
    const state = database.prepare("SELECT * FROM database_states").get();
    database.exec("BEGIN IMMEDIATE");
    installCurrentWorkbookTables(database);
    database.exec("COMMIT");
    const after = database.prepare("SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();
    expect(after.filter(row => existingSchema.some(before => before.name === row.name))).toEqual(existingSchema);
    expect(database.prepare("SELECT * FROM database_states").get()).toEqual(state);
    const transaction = <T>(work: () => T): T => {
      database.exec("BEGIN IMMEDIATE");
      try { const result = work(); database.exec("COMMIT"); return result; }
      catch (error) { database.exec("ROLLBACK"); throw error; }
    };
    const service = () => createWorkbookLibraryService({ sync: unexpectedWorkbookSync,
      clock: manualClock(new Date("2026-10-12T00:00:00.000Z")),
      repository: createWorkbookLibraryRepository({ database, mutate: work => transaction(() => work().result), read: transaction }),
    });
    const first = service().create({ name: "Dates.xlsx", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "Dates", width: 1, hidden: [], rows: [{ id: "source-1", cells: [{ value: new Date("2026-01-01T00:00:00.000Z") }] }] }] });
    const second = service().save(first.libraryId, 1, { ...first.workbook, name: "Saved.xlsx" });
    database.close();
    database = new DatabaseSync(path);
    expect(service().read(first.libraryId)).toEqual(second);
    expect(service().list()).toEqual([second]);
    expect(database.prepare("SELECT * FROM database_states").get()).toEqual(state);
  } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
});

it("does not initialize schema implicitly when constructing the repository", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const repository = createWorkbookLibraryRepository({ database, mutate: work => work().result, read: work => work() });
    expect(database.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
    expect(() => repository.list()).toThrow(expect.objectContaining({ code: "WORKBOOK_STORAGE_FAILED" }));
  } finally { database.close(); }
});

it('recognizes only the exact single seeded type without hiding its raw inventory count', () => {
  const database = new DatabaseSync(':memory:');
  try {
    installCurrentWorkbookTables(database);
    const original = { id: 'general', name: 'General workbook', keyFieldId: null, fields: [], defaultWorkbookId: null };
    expect(hasOnlyInitialWorkbookType(database)).toBe(true);
    expect(database.prepare('SELECT COUNT(*) AS count FROM workbook_types').get()?.count).toBe(1);
    for (const changed of [
      { ...original, name: 'Edited' }, { ...original, fields: ['eid'] },
      { ...original, keyFieldId: 'eid', fields: ['eid'] }, { ...original, defaultWorkbookId: 'workbook' },
      { ...original, id: 'other' },
    ]) {
      database.prepare('UPDATE workbook_types SET payload_json=? WHERE id=?').run(JSON.stringify(changed), 'general');
      const before = database.prepare('SELECT * FROM workbook_types').all();
      expect(hasOnlyInitialWorkbookType(database)).toBe(false);
      expect(database.prepare('SELECT * FROM workbook_types').all()).toEqual(before);
    }
    database.prepare('UPDATE workbook_types SET payload_json=?').run(JSON.stringify(original));
    database.prepare('INSERT INTO workbook_types VALUES(?,?)').run('extra', JSON.stringify({ ...original, id: 'extra' }));
    expect(hasOnlyInitialWorkbookType(database)).toBe(false);
    expect(database.prepare('SELECT COUNT(*) AS count FROM workbook_types').get()?.count).toBe(2);
    database.exec('DELETE FROM workbook_types');
    expect(hasOnlyInitialWorkbookType(database)).toBe(false);
  } finally { database.close(); }
});
