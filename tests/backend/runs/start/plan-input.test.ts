import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { planStart } from "../../../../src/backend/runs/start/plan.js";
import { createWorkbookReferenceCapture } from "../../../../src/backend/workbooks/workbook-library-service.js";
import type { WorkbookLibraryRepository } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import type { SavedWorkbook } from "../../../../src/models/dashboard/workbooks.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";

const NOW_ISO = IsoInstantSchema.parse("2026-11-02T00:00:00.000Z");
const descriptor = workflowModuleOf("onbase-lookup").descriptor;

function unused(): never {
  throw new Error("unused workbook repository method");
}

function sheet(bindings: readonly { id: string; fieldId: string | null; basis: "manual" | "unmapped" }[], values: readonly string[]) {
  return {
    id: "people", name: "People", width: bindings.length, hidden: [], headerRow: 1,
    columnBindings: bindings.map((binding, index) => ({ ...binding, sourceColumn: index, sourceHeader: binding.id })),
    rows: [{ id: "header", cells: bindings.map(binding => ({ value: binding.id })) }, { id: "row-0", cells: values.map(value => ({ value })) }],
  };
}

function record(bindings: readonly { id: string; fieldId: string | null; basis: "manual" | "unmapped" }[], values: readonly string[]): SavedWorkbook {
  return { libraryId: "roster", version: 1, createdAt: NOW_ISO, savedAt: NOW_ISO,
    workbook: { name: "Roster", libraryId: "roster", themes: [], hasFormulas: false, sheets: [sheet(bindings, values)] } };
}

function repository(saved: SavedWorkbook): WorkbookLibraryRepository {
  return {
    lastUsed: () => undefined, rememberLastUsed: unused, create: unused, read: () => saved, list: unused, listWithType: unused,
    save: unused, creation: unused, types: unused, putType: unused, metadata: unused, enqueue: unused, drain: unused, operation: unused,
    journal: unused, hasQueuedOperation: unused, runOperations: unused,
    catalog: () => [{ libraryId: "roster", version: 1, name: "Roster", updatedAt: NOW_ISO, worksheets: [{ id: "people", name: "People" }],
      rowCount: 1, metadata: { typeId: "local", sharePoint: null }, type: { id: "local", name: "Local", keyFieldId: null, fields: [], defaultWorkbookId: null },
      state: { libraryId: "roster", revision: 1, origin: { kind: "local" }, removed: false, pinned: false, tags: [] } }],
    libraryState: unused, runVersion: unused, recordSync: unused, libraryActionRecord: unused, libraryAction: unused, atomically: unused,
  };
}

function plan(saved: SavedWorkbook, selectedRow?: { sheetId: string; rowId: string }) {
  return planStart({
    authority: { authority: { runs: { listByItem: () => [] } } },
    workbooks: { createReferenceCapture: () => createWorkbookReferenceCapture(repository(saved)) },
    clock: manualClock(new Date(NOW)), ids: sequentialIdFactory("b"), planTtlMs: 600_000,
  }, {
    descriptor, submissions: [{ emplId: "10000001" }], dryRun: false, priority: "bulk", shape: "single",
    configFingerprint: CONFIG_SNAPSHOT.fingerprint, configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, plannedBy: "local-operator",
    workbookReferences: [{ entry: 1, typeId: "reference-check", libraryId: "roster", sheetId: "people", expectedVersion: 1,
      ...(selectedRow === undefined ? {} : { selectedRow }) }],
  });
}

describe("OnBase Start worksheet key mapping", () => {
  it("plans a uniquely mapped employee key column", () => {
    const saved = record([{ id: "eid", fieldId: "eid", basis: "manual" }], ["10000001"]);
    const wire = plan(saved, { sheetId: "people", rowId: "row-0" });
    assert.deepEqual(wire.refused, []);
    assert.equal(wire.planned.length, 1);
  });

  it.each([
    ["a direct Start", undefined],
    ["a saved-row Start", { sheetId: "people", rowId: "row-0" }],
  ] as const)("refuses %s when the employee key column is mapped twice", (_name, selectedRow) => {
    const saved = record([
      { id: "eid-a", fieldId: "eid", basis: "manual" },
      { id: "eid-b", fieldId: "eid", basis: "manual" },
    ], ["10000001", "10000002"]);
    const wire = plan(saved, selectedRow);
    assert.equal(wire.planned.length, 0);
    assert.deepEqual(wire.refused.map(refusal => [refusal.code, refusal.message]), [
      ["capability-unavailable", ERROR_CATALOG.WORKBOOK_FIELDS_DUPLICATE.text],
    ]);
  });

  it("refuses Start when the employee key column is not mapped", () => {
    const saved = record([{ id: "name", fieldId: "fullName", basis: "manual" }], ["Example"]);
    const wire = plan(saved);
    assert.equal(wire.planned.length, 0);
    assert.deepEqual(wire.refused.map(refusal => [refusal.code, refusal.message]), [
      ["capability-unavailable", ERROR_CATALOG.WORKBOOK_FIELDS_MISSING.text],
    ]);
  });

  it("plans valid employee IDs and refuses only the malformed entry", () => {
    const wire = planStart({
      authority: { authority: { runs: { listByItem: () => [] } } },
      clock: manualClock(new Date(NOW)), ids: sequentialIdFactory("c"), planTtlMs: 600_000,
    }, {
      descriptor, submissions: [{ emplId: "10000001" }, { emplId: "not-an-eid" }, { emplId: "10000002" }], dryRun: false,
      priority: "bulk", shape: "single", configFingerprint: CONFIG_SNAPSHOT.fingerprint,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, plannedBy: "local-operator",
    });
    assert.deepEqual(wire.planned.map(entry => entry.rawInput), [{ emplId: "10000001" }, { emplId: "10000002" }]);
    assert.deepEqual(wire.refused.map(refusal => [refusal.entry, refusal.code]), [[2, "input-invalid"]]);
  });
});
