import { planStart } from "../../../src/backend/runs/start/plan.js";
import { registeredModule } from "../../support/helpers/registered-workflows.js";
import { processEidWorkflow } from "../../../src/workflows/process-eid/workflow.js";
import { CONFIG_SNAPSHOT, NOW, UUID_4 } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../support/fixtures/phase1f-run-fixtures.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { describe, expect, it } from "vitest";
import { masterWorkbookFixture } from "./master-workbook.js";
import { bindRunWorkbookReference, parseRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import { bindProcessEidRoster } from "../../../src/rules/process-eid/roster.js";
import { processEidNameMatch } from "../../../src/rules/process-eid/name-match.js";

const { open } = masterWorkbookFixture();
function fixture(legal = true, count = 1) {
  const f = open();
  const fields = ["livedName", "transactionNumber", "eid", ...(legal ? ["fullName"] : [])];
  const workbook = f.service.create({ name: "Roster", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "Roster", hidden: [], width: fields.length, headerRow: 1,
    columnBindings: fields.map((fieldId, column) => ({ id: `column-${String(column)}`, sourceColumn: column, sourceHeader: fieldId, fieldId, basis: "manual" })),
    rows: [{ id: "header", cells: fields.map(value => ({ value })) },
      ...Array.from({ length: count }, (_, index) => ({ id: index === 0 ? "person" : `person-${index}`, sourceRow: 6 + index,
        cells: ["Jordan Sampleworker", "T009000001", "Pending", ...(legal ? ["Avery Legalperson"] : [])].map(value => ({ value })) }))] }] });
  const request = { kind: "selected-source", typeId: "process-eid-roster", keyFieldId: "transactionNumber", fields: ["livedName", "transactionNumber", "eid"],
    writableFields: [], optionalFields: ["fullName"], mode: "all", keys: [], libraryId: workbook.libraryId, sheetId: "sheet", expectedVersion: 1 };
  return { ...f, workbook, request };
}
describe("optional mapped fields in approved captures", () => {
  it("keeps missing optional mappings absent and every required field strict", () => {
    const f = fixture(false), snapshot = f.service.snapshot(f.request);
    expect(snapshot.type.fields).toEqual(f.request.fields);
    expect(() => f.service.snapshot({ ...f.request, fields: [...f.request.fields, "fullName"] })).toThrow();
  });
  it("discloses a mapped legal spelling in the retained source and uses it for match and mismatch", () => {
    const f = fixture(), snapshot = f.service.snapshot(f.request);
    const { kind: _kind, keyFieldId: _key, writableFields: _writes, optionalFields: _optional, keys: _keys, ...request } = f.request;
    const bound = bindRunWorkbookReference({ ...request, fields: snapshot.type.fields }, snapshot);
    expect(parseRunWorkbookReference(bound).request.fields).toContain("fullName");
    const row = bindProcessEidRoster([bound]).rows[0];
    expect(row.rowId).toBe("person");
    expect(row.sourceOrder).toBe(1);
    expect(processEidNameMatch("Avery Legalperson", row)).toEqual({ tier: "same", matchedAgainst: "legal" });
    expect(processEidNameMatch("Unrelated Differentperson", row).tier).toBe("different");
  });
  it("refuses duplicate optional mappings at the stored workbook boundary", () => {
    const f = fixture();
    const changed = structuredClone(f.workbook);
    changed.version = 2;
    changed.workbook.sheets[0].columnBindings?.push({ id: "duplicate-legal", sourceColumn: 0, sourceHeader: "duplicate", fieldId: "fullName", basis: "manual" });
    expect(() => f.repository.save(changed, 1)).toThrow(/invalid column bindings/u);
  });
  it("refuses a changed mapping version at the next capture and keeps the earlier snapshot unchanged", () => {
    const f = fixture(), snapshot = f.service.snapshot(f.request);
    const changed = structuredClone(f.workbook);
    changed.version = 2;
    changed.workbook.sheets[0].columnBindings = changed.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId === "fullName" ? { ...binding, fieldId: null, basis: "unmapped" } : binding);
    f.repository.save(changed, 1);
    expect(() => f.service.createReferenceCapture()(f.request)).toThrow(expect.objectContaining({ code: "WORKBOOK_VERSION_CONFLICT" }));
    expect(snapshot.rows[0].matches[0].values.fullName).toBe("Avery Legalperson");
  });
});

function planning(f: ReturnType<typeof fixture>) {
  const descriptor = registeredModule(processEidWorkflow).descriptor;
  const deps = { workbooks: f.service, authority: { authority: { runs: { listByItem: () => [] } } },
    clock: manualClock(new Date(NOW)), ids: sequentialIdFactory("b"), planTtlMs: 600_000 };
  const request = { descriptor, submissions: [{ source: "roster" }], dryRun: false,
    priority: "bulk" as const, shape: "operation" as const, configFingerprint: CONFIG_SNAPSHOT.fingerprint, configSnapshotId: UUID_4, plannedBy: "local-operator",
    workbookReferences: [{ entry: 1, libraryId: f.workbook.libraryId, sheetId: "sheet", expectedVersion: 1 }] };
  return { deps, request };
}

it("refuses an oversized roster at Start with the actual row count and result limit", () => {
  const { deps, request } = planning(fixture(false, 6250));
  const plan = planStart(deps, request);
  expect(plan.planned).toHaveLength(0);
  expect(plan.refused).toMatchObject([{ code: "capability-unavailable", message: "The roster has 6,250 rows. The results workbook limit is 6,249 rows." }]);
});

it("rechecks the optional mapping version during Start planning and refuses forged captured roster input", () => {
  const f = fixture();
  const { deps, request } = planning(f);
  const initial = planStart(deps, request);
  expect(initial.planned).toHaveLength(1);
  expect(initial.planned[0].input.value).toMatchObject({ source: "roster", roster: { rows: [{ legalName: "Avery Legalperson" }] } });
  const current = f.service.read(f.workbook.libraryId);
  const changed = structuredClone(current.workbook);
  changed.sheets[0].columnBindings = changed.sheets[0].columnBindings?.map(binding => binding.fieldId === "fullName" ? { ...binding, fieldId: null, basis: "unmapped" } : binding);
  f.service.save(f.workbook.libraryId, current.version, changed);
  const stale = planStart(deps, request);
  expect(stale.planned).toHaveLength(0);
  expect(stale.refused).toHaveLength(1);
  const forged = planStart(deps, { ...request, submissions: [{ source: "roster", roster: initial.planned[0].input.value }] });
  expect(forged.planned).toHaveLength(0);
  expect(forged.refused[0].code).toBe("input-invalid");
});
