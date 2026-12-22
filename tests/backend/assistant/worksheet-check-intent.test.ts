import assert from 'node:assert/strict';
import { it } from 'vitest';
import { checkFollowUp, scopedCheckQuestion } from '../../../src/backend/assistant/worksheet-check-intent.js';
import { type CheckMemory, planWorksheetCheck } from '../../../src/backend/assistant/worksheet-check-plan.js';

const DOCUMENT = 'emergency-contact' as const;

const scope = { kind: 'selected' as const, libraryId: 'fixture-library', sheetId: 'sheet-1', version: 1, rowIds: ['row-1'] };
const pending: CheckMemory = { scope, details: { document: DOCUMENT, source: undefined } };
const completed: CheckMemory = { ...pending, details: { document: DOCUMENT, source: 'onbase-presence' }, result: {
  checkedAt: '2030-01-01T00:00:00.000Z', outcome: { source: 'onbase-presence', rows: [], invalid: [], worksheet: 1,
    sourceRows: 1, worksheetName: 'Roster sheet', workbookName: 'Roster book', stopped: false, startRefusal: undefined, stopUnconfirmed: 0 },
} };

it.each([
  ['Which of these people have an Emergency Contact document filed by Relay?', DOCUMENT, 'relay-filing'],
  ['Do they have an Emergency Contact document currently on file?', DOCUMENT, 'onbase-presence'],
  ['Which of these people have an Emergency Contact document?', DOCUMENT, undefined],
  ['Which people have Emergency Contact documents filed by Relay and currently on file?', DOCUMENT, undefined],
] as const)('reads the document and record source from %s', (message, document, source) => {
  const plan = planWorksheetCheck({ message, worksheet: scope }, undefined);
  assert.deepEqual(plan, { kind: 'scoped', scope, details: { document, source } });
  assert.equal(scopedCheckQuestion({ document, source }) === undefined, document !== undefined && source !== undefined);
});

it.each([
  'What can Relay do?', 'How does Relay upload Emergency Contact documents?', 'Which workflows are running?', 'Check this sheet for duplicates',
  'Which people are currently on leave?', 'Which rows are currently blank?', 'Is their emergency contact phone number currently valid?',
  'How many people did Relay onboard?', 'What can Relay do with this sheet?', 'How do I import this sheet?', 'Which of these rows were uploaded?',
])('leaves %s to the model', text => {
  for (const worksheet of [undefined, scope]) {
    for (const memory of [undefined, pending, completed]) {
      assert.equal(planWorksheetCheck({ message: text, worksheet }, memory), undefined);
    }
  }
});

it.each([
  ['Who is missing?', 'relay-filing', 'not-found'],
  ["Which ones aren't on file?", 'onbase-presence', 'not-found'],
  ['Show the failed ones', 'relay-filing', 'failed'],
  ['Which rows have no valid employee ID?', 'relay-filing', 'invalid'],
  ["Which rows don't have a valid employee ID?", 'relay-filing', 'invalid'],
  ['Which employee IDs are not valid?', 'relay-filing', 'invalid'],
  ['Which ones are not valid?', 'onbase-presence', 'invalid'],
  ['Which rows were skipped?', 'onbase-presence', 'invalid'],
  ['Which of these rows were skipped?', 'onbase-presence', 'invalid'],
  ['Which of these rows were filed?', 'relay-filing', undefined],
  ['Export the results', 'onbase-presence', 'export'],
  ['Which are currently on file?', 'relay-filing', undefined],
  ['Who was filed by Relay?', 'onbase-presence', undefined],
  ['Who are you?', 'relay-filing', undefined],
  ['Which people are missing a phone number?', 'relay-filing', undefined],
] as const)('reads the follow-up %s about a %s result as %s', (text, source, expected) => {
  assert.equal(checkFollowUp(text, source), expected);
});

const other = { ...scope, kind: 'sheet' as const, sheetId: 'sheet-2', rowIds: ['row-2'] };

it('uses the original capture for a short answer to a pending source question', () => {
  const plan = planWorksheetCheck({ message: 'Filed by Relay', worksheet: other }, pending);
  assert.deepEqual(plan, { kind: 'scoped', scope, details: { document: DOCUMENT, source: 'relay-filing' } });
});

it.each([
  'Are these on file in OnBase?', 'Emergency contact documents filed by Relay', 'Check these again',
])('uses the new capture after a result for %s', message => {
  const plan = planWorksheetCheck({ message, worksheet: other }, completed);
  assert.deepEqual(plan?.kind === 'scoped' && plan.scope, other);
});

it('uses the new capture for a complete question while a source answer is pending', () => {
  const plan = planWorksheetCheck({ message: 'Are these on file in OnBase?', worksheet: other }, pending);
  assert.deepEqual(plan?.kind === 'scoped' && plan.scope, other);
});

it('requires a capture for this sheet even after an earlier result', () => {
  const message = 'Which people in this sheet have Emergency Contact documents on file in OnBase?';
  assert.equal(planWorksheetCheck({ message }, completed)?.kind, 'notice');
  const followUp = planWorksheetCheck({ message: 'Are they currently on file?' }, completed);
  assert.deepEqual(followUp?.kind === 'scoped' && followUp.scope, scope);
});

it.each([
  ['Check the whole sheet for Emergency Contact documents in OnBase', scope],
  ['Check the selected rows for Emergency Contact documents in OnBase', other],
  ['Check the matching rows for Emergency Contact documents in OnBase', other],
  ['Which of these people hired in May have Emergency Contact documents on file?', other],
  ['Which people in Finance have Emergency Contact documents on file?', other],
  ['Which people have Emergency Contact documents on file and work in Finance?', other],
  ['Check all 11 rows for Emergency Contact documents in OnBase', scope],
  ['Which of these people where Status is Active have an Emergency Contact document filed by Relay?', scope],
] as const)('asks for a matching capture for %s', (message, worksheet) => {
  const plan = planWorksheetCheck({ message, worksheet }, undefined);
  assert.ok(plan?.kind === 'notice');
  assert.match(plan.text, /select|filter|search/iu);
});

it.each([
  ['Check the whole sheet for Emergency Contact documents in OnBase', other],
  ['Check the selected rows for Emergency Contact documents in OnBase', scope],
  ['Check the matching rows for Emergency Contact documents in OnBase', { ...scope, kind: 'filtered' }],
  ['Which people in this sheet have Emergency Contact documents on file in OnBase?', other],
] as const)('accepts the matching capture for %s', (message, worksheet) => {
  const plan = planWorksheetCheck({ message, worksheet }, undefined);
  assert.deepEqual(plan?.kind === 'scoped' && plan.scope, worksheet);
});
