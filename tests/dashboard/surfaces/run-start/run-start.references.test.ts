import { createRunLaunchService } from '../../../../src/dashboard/surfaces/run-start/run-launch-model.js';
import { StartPlanRequestSchema, StartPlanWireSchema } from '../../../../src/models/dashboard/start-plan.js';
import { expect, it } from 'vitest';
import { workbookRowChoices } from '../../../../src/dashboard/surfaces/run-start/run-workbook-rows-model.js';
import { EditableWorkbookWireSchema } from '../../../../src/models/dashboard/workbooks.js';
import { launchWorkbookReferences } from '../../../../src/dashboard/surfaces/run-start/run-start-references.js';
import { WorkbookLibraryEntrySchema } from '../../../../src/models/dashboard/workbook-library.js';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { workflowModuleOf } from '../../../../src/backend/app/registries/workflow-registry.js';
import { previewRunInput } from '../../../../src/dashboard/surfaces/run-start/run-start-input-preview.js';

const entry = WorkbookLibraryEntrySchema.parse({ libraryId: 'roster', version: 3, name: 'Roster.xlsx', updatedAt: '2026-11-01T00:00:00Z', rowCount: 1,
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 'roster-type', sharePoint: null },
  type: { id: 'roster-type', name: 'Roster', keyFieldId: 'email', fields: ['email', 'fullName'], defaultWorkbookId: 'roster' },
  state: { libraryId: 'roster', revision: 4, removed: false, pinned: false, tags: [], origin: { kind: 'local' } } });
const selections = { 'roster-type': { libraryId: 'roster', sheetIds: ['people'] } };
const sources = [{ libraryId: 'roster', version: 3, sheetId: 'people' }];
it('sends the exact content revision and selection identity for each parsed input', () => {
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 2, eligibleSources: sources })).toEqual([
    { entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 },
    { entry: 2, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 },
  ]);
});
it('sends no reference for a workflow whose only spreadsheet need is the optional check', () => {
  expect(launchWorkbookReferences({ requiredTypes: [], catalog: [entry], selections: {}, submissionCount: 2, eligibleSources: sources })).toEqual([]);
  expect(launchWorkbookReferences({ requiredTypes: [], catalog: [], selections: {}, submissionCount: 1, eligibleSources: [] })).toEqual([]);
});
it('sends each check pick with its declaration beside the required reference, for every parsed input', () => {
  const check = { typeId: 'reference-check', picks: [{ libraryId: 'roster', version: 3, sheetId: 'people' }] };
  expect(launchWorkbookReferences({ requiredTypes: [], catalog: [entry], selections: {}, submissionCount: 2,
    eligibleSources: sources, selectedRows: undefined, checks: check })).toEqual([1, 2].map(number => (
    { typeId: 'reference-check', entry: number, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 })));
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 1, eligibleSources: sources, selectedRows: undefined, checks: check })).toEqual([
    { entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 },
    { typeId: 'reference-check', entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 },
  ]);
  expect(launchWorkbookReferences({ requiredTypes: [], catalog: [entry], selections: {}, submissionCount: 1,
    eligibleSources: sources, selectedRows: undefined, checks: { typeId: 'reference-check', picks: [] } })).toEqual([]);
  expect(() => launchWorkbookReferences({ requiredTypes: [], catalog: [entry], selections: {}, submissionCount: 1, eligibleSources: [], selectedRows: undefined, checks: check })).toThrow();
  expect(() => launchWorkbookReferences({ requiredTypes: [], catalog: [], selections: {}, submissionCount: 1, eligibleSources: sources, selectedRows: undefined, checks: check })).toThrow();
});
it('sends one OnBase lookup with the selected roster worksheet and its exact version', () => {
  const { descriptor } = workflowModuleOf('onbase-lookup');
  const { workbookCheck, surfaces: { inputRun } } = descriptor;
  if (workbookCheck === undefined || inputRun === undefined) throw new Error('OnBase lookup entry is unavailable');
  const { submissions } = previewRunInput(inputRun, '10000001', {});
  const roster = WorkbookLibraryEntrySchema.parse({ ...entry, type: { ...entry.type, keyFieldId: 'eid', fields: ['eid'] } });
  const workbookReferences = launchWorkbookReferences({ requiredTypes: [], catalog: [roster], selections: {},
    submissionCount: submissions.length, eligibleSources: sources, checks: { typeId: workbookCheck.id, picks: sources } });
  const request = StartPlanRequestSchema.parse({ workflowId: descriptor.id, submissions, dryRun: false,
    browserMode: 'headless', captureBrowserScreenshots: false, workbookReferences });
  expect(request.submissions).toEqual([{ emplId: '10000001' }]);
  expect(request.workbookReferences).toEqual([{ typeId: 'reference-check', entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 }]);
});

it('attaches an optional check row to its own lookup submission', () => {
  const { descriptor } = workflowModuleOf('onbase-lookup');
  const capability = descriptor.surfaces.inputRun?.workbookRows;
  expect(capability).toEqual({ typeId: 'reference-check', inputField: 'emplId' });
  const selectedRow = { sheetId: 'people', rowId: 'first' };
  expect(launchWorkbookReferences({ requiredTypes: [], catalog: [entry], selections: {}, submissionCount: 1,
    eligibleSources: sources, selectedRows: { typeId: 'reference-check', rows: [selectedRow] },
    checks: { typeId: 'reference-check', picks: sources } })).toEqual([
    { typeId: 'reference-check', entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3, selectedRow },
  ]);
});

it('names the missing required reference when only a check spreadsheet is picked', () => {
  const check = { typeId: 'reference-check', picks: [{ libraryId: 'roster', version: 3, sheetId: 'people' }] };
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: {}, submissionCount: 1,
    eligibleSources: sources, selectedRows: undefined, checks: check })).toThrow(ERROR_CATALOG.WORKBOOK_REFERENCE_MISSING.text);
});
it('refuses missing reference identities, unavailable spreadsheets', () => {
  expect(() => launchWorkbookReferences({ requiredTypes: ['missing'], catalog: [entry], selections, submissionCount: 1, eligibleSources: sources })).toThrow();
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [], selections, submissionCount: 1, eligibleSources: sources })).toThrow();
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry],
    selections: { 'roster-type': { libraryId: 'deleted', sheetIds: ['people'] } }, submissionCount: 1, eligibleSources: sources })).toThrow();
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [{ ...entry, state: { ...entry.state, origin: { kind: 'unavailable',
    code: 'WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE' } } }], selections, submissionCount: 1, eligibleSources: sources })).toThrow();
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 1, eligibleSources: [] })).toThrow();
});
it('sends one reference per chosen worksheet and attaches a picked row only to its own sheet', () => {
  const several = { 'roster-type': { libraryId: 'roster', sheetIds: ['people', 'staff'] } };
  const both = [...sources, { libraryId: 'roster', version: 3, sheetId: 'staff' }];
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: several, submissionCount: 1, eligibleSources: both })).toEqual(['people', 'staff'].map(sheetId => (
    { entry: 1, libraryId: 'roster', sheetId, expectedVersion: 3 })));
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: several, submissionCount: 1, eligibleSources: sources })).toThrow();
  const row = { sheetId: 'staff', rowId: 'first' };
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: several,
    submissionCount: 1, eligibleSources: both, selectedRows: { typeId: 'roster-type', rows: [row] } })).toEqual([
    { entry: 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 },
    { entry: 1, libraryId: 'roster', sheetId: 'staff', expectedVersion: 3, selectedRow: row },
  ]);
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: several, submissionCount: 1, eligibleSources: both,
    selectedRows: { typeId: 'roster-type', rows: [{ ...row, sheetId: 'unknown' }] } })).toThrow(ERROR_CATALOG.WORKBOOK_INVALID.text);
});

it('refuses eligibility computed for a stale content revision', () => {
  const stale = [{ libraryId: 'roster', version: 2, sheetId: 'people' }];
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 1, eligibleSources: stale })).toThrow();
});

it('pairs each selected physical row with its own ordinary entry and leaves single-source fresh references unselected', () => {
  const rows = [{ sheetId: 'people', rowId: 'first' }, { sheetId: 'people', rowId: 'second' }];
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 2,
    eligibleSources: sources, selectedRows: { typeId: 'roster-type', rows } })).toEqual(rows.map((selectedRow, index) => ({
    entry: index + 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3, selectedRow,
  })));
  expect(launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections, submissionCount: 1, eligibleSources: sources })[0]).not.toHaveProperty('selectedRow');
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections,
    submissionCount: 1, eligibleSources: sources, selectedRows: { typeId: 'roster-type', rows } })).toThrow();
});

it('projects full selected row choices into coordinate-only strict request references', () => {
  const workbook = EditableWorkbookWireSchema.parse({ name: 'Saved roster', libraryId: 'roster', themes: [], hasFormulas: false,
    sheets: ['people'].map(id => ({ id, name: id, width: 1, hidden: [],
      columnBindings: [{ id: 'email-column', sourceColumn: 0, sourceHeader: 'Email', fieldId: 'email', basis: 'manual' }],
      rows: [{ id: 'header', cells: [{ value: 'Email' }] }, { id: 'first', cells: [{ value: 'duplicate@example.test' }] }, { id: 'second', cells: [{ value: 'other@example.test' }] }],
    })),
  });
  const rows = workbookRowChoices(workbook, 'email', 'people');
  expect(rows[0]).toHaveProperty('sourceLabel'); expect(rows[0]).toHaveProperty('key');
  const references = launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections,
    submissionCount: rows.length, eligibleSources: sources, selectedRows: { typeId: 'roster-type', rows } });
  const expected = ['first', 'second'].map((rowId, index) => ({ entry: index + 1, libraryId: 'roster', sheetId: 'people', expectedVersion: 3, selectedRow: { sheetId: 'people', rowId } }));
  expect(JSON.parse(JSON.stringify(references))).toEqual(expected);
  const parsed = StartPlanRequestSchema.parse({ workflowId: 'row-workflow', submissions: rows.map(() => ({ email: 'duplicate@example.test', mode: 'new-hire' })),
    dryRun: false, browserMode: 'headed', captureBrowserScreenshots: true, workbookReferences: references });
  expect(parsed.workbookReferences).toEqual(expected);
});

const request = StartPlanRequestSchema.parse({ workflowId: 'row-workflow', submissions: [{ email: 'one@example.test' }, { email: 'two@example.test' }, { email: 'three@example.test' }],
  dryRun: false, browserMode: 'headed', captureBrowserScreenshots: true,
  workbookReferences: [1, 2, 3].map(entry => ({ entry, libraryId: 'roster', sheetId: 'people', expectedVersion: 3, selectedRow: { sheetId: 'people', rowId: `row-${entry}` } })) });
const reference = (row: number) => ({ libraryId: 'roster', version: 3, worksheets: entry.worksheets.map(sheet => ({ sheetId: sheet.id, name: sheet.name })), type: entry.type, selectedRow: { sheetId: 'people', rowId: `row-${row}` } });
const plan = StartPlanWireSchema.parse({ wireVersion: 1, startPlanId: '10000000-0000-4000-8000-000000000001', workflowId: request.workflowId, expectedVersion: 1,
  expiresAt: '2026-11-04T00:00:00Z', dryRun: false, priority: 'interactive', plannedBy: 'local-operator', configSnapshotId: '10000000-0000-4000-8000-000000000002',
  fingerprints: Object.fromEntries(['descriptorFingerprint', 'configFingerprint', 'ingressSchemaHash', 'canonicalInputSchemaHash', 'inputFingerprint'].map(key => [key, 'a'.repeat(64)])),
  planned: [1, 3].map(row => ({ logicalKey: `row-${row}`, title: `Row ${row}`, matchKey: `row-${row}`, workbookReferences: [reference(row)] })),
  refused: [{ entry: 2, code: 'input-invalid', message: 'Second row refused' }],
});
const unexpected = async (): Promise<never> => { throw new Error('Unexpected client call'); };
function launch(proposed: unknown) {
  return createRunLaunchService({ submitStartPlan: async () => StartPlanWireSchema.parse(proposed), rerunValues: unexpected, previewRerunWarnings: unexpected, dashboardDay: unexpected, itemAttemptHistory: unexpected }, 'local-operator');
}

it('matches each ordered accepted reference to its own entry after a partial refusal', async () => {
  expect(await launch(plan).preview(request)).toEqual(plan);
  expect(await launch({ ...plan, planned: [], refused: [1, 2, 3].map(entry => ({ entry, code: 'input-invalid', message: 'Refused' })) }).preview(request)).toMatchObject({ planned: [] });
});

it.each(['swapped', 'missing', 'foreign', 'wrong-revision'] as const)('refuses a %s selected-row reference even when another entry could match it', async kind => {
  const proposed = structuredClone(plan);
  const refs = proposed.planned.map(entry => entry.workbookReferences);
  if (kind === 'swapped') { proposed.planned[0].workbookReferences = refs[1]; proposed.planned[1].workbookReferences = refs[0]; }
  else {
    const returned = proposed.planned[0].workbookReferences?.[0];
    expect(returned).toBeDefined();
    if (returned !== undefined) {
      if (kind === 'missing') delete returned.selectedRow;
      else if (kind === 'foreign') returned.selectedRow = { sheetId: 'foreign', rowId: 'row-1' };
      else returned.version = 2;
    }
  }
  await expect(launch(proposed).preview(request)).rejects.toMatchObject({ name: 'RUN_LAUNCH_PLAN_IDENTITY_MISMATCH' });
});

it.each(['duplicate', 'out-of-range', 'incomplete'] as const)('refuses %s refusal coverage', async kind => {
  const proposed = structuredClone(plan);
  if (kind === 'duplicate') {
    proposed.planned = proposed.planned.slice(0, 1);
    proposed.refused = [proposed.refused[0], { ...proposed.refused[0] }];
  } else if (kind === 'out-of-range') {
    proposed.refused = [{ entry: 4, code: 'input-invalid', message: 'Foreign' }];
    proposed.planned[1].workbookReferences = [reference(2)];
  } else proposed.refused = [];
  await expect(launch(proposed).preview(request)).rejects.toMatchObject({ name: 'RUN_LAUNCH_PLAN_IDENTITY_MISMATCH' });
});

it('refuses missing returned references and selections outside the input vector', async () => {
  const proposed = structuredClone(plan);
  delete proposed.planned[0].workbookReferences;
  await expect(launch(proposed).preview(request)).rejects.toMatchObject({ name: 'RUN_LAUNCH_PLAN_IDENTITY_MISMATCH' });
  await expect(launch(plan).preview({ ...request, workbookReferences: [...(request.workbookReferences ?? []), { entry: 4, libraryId: 'roster', sheetId: 'people', expectedVersion: 3 }] })).rejects.toMatchObject({ name: 'RUN_LAUNCH_PLAN_IDENTITY_MISMATCH' });
});

it('names a required reference with no selection as a plain refusal, not a malformed workbook', () => {
  expect(() => launchWorkbookReferences({ requiredTypes: ['roster-type'], catalog: [entry], selections: {}, submissionCount: 1,
    eligibleSources: sources })).toThrow('Add the reference spreadsheet this run looks people up in. One picked only as a check does not count.');
});
