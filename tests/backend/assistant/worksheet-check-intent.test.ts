import assert from 'node:assert/strict';
import { it } from 'vitest';
import { checkFollowUp, scopedCheckDetails, scopedCheckQuestion } from '../../../src/backend/assistant/worksheet-check-intent.js';
import { planWorksheetCheck } from '../../../src/backend/assistant/worksheet-check-plan.js';

const DOCUMENT = 'emergency-contact' as const;

it.each([
  ['Which of these people have an Emergency Contact document filed by Relay?', DOCUMENT, 'relay-filing'],
  ['Do they have an Emergency Contact document currently on file?', DOCUMENT, 'onbase-presence'],
  ['Which of these people have an Emergency Contact document?', DOCUMENT, undefined],
  ['Which people have Emergency Contact documents filed by Relay and currently on file?', DOCUMENT, undefined],
  ['Which of these rows were uploaded?', undefined, undefined],
] as const)('reads the document and record source from %s', (text, document, source) => {
  const details = scopedCheckDetails(text);
  assert.deepEqual(details, { document, source });
  assert.equal(scopedCheckQuestion({ document, source }) === undefined, document !== undefined && source !== undefined);
});

it.each(['What can Relay do?', 'How does Relay upload Emergency Contact documents?', 'Which workflows are running?', 'Check this sheet for duplicates'])('leaves %s to the model', text => {
  assert.equal(scopedCheckDetails(text), undefined);
  assert.equal(scopedCheckDetails(text, { document: DOCUMENT, source: 'relay-filing' }), undefined);
});

it.each([
  ['Who is missing?', 'relay-filing', 'not-found'],
  ["Which ones aren't on file?", 'onbase-presence', 'not-found'],
  ['Show the failed ones', 'relay-filing', 'failed'],
  ['Which rows have no valid employee ID?', 'relay-filing', 'invalid'],
  ['Export the results', 'onbase-presence', 'export'],
  ['Which are currently on file?', 'relay-filing', undefined],
  ['Who was filed by Relay?', 'onbase-presence', undefined],
  ['Who are you?', 'relay-filing', undefined],
  ['Which people are missing a phone number?', 'relay-filing', undefined],
] as const)('reads the follow-up %s about a %s result as %s', (text, source, expected) => {
  assert.equal(checkFollowUp(text, source), expected);
});

it('answers a source question for the rows first captured, not the rows displayed later', () => {
  const scope = { kind: 'selected' as const, libraryId: 'fixture-library', sheetId: 'sheet-1', version: 1, rowIds: ['row-1'] };
  const memory = { scope, details: { document: DOCUMENT, source: undefined } };
  const plan = planWorksheetCheck({ message: 'Filed by Relay', worksheet: { ...scope, rowIds: ['row-2'] } }, memory);
  assert.deepEqual(plan, { kind: 'scoped', scope, details: { document: DOCUMENT, source: 'relay-filing' } });
  assert.equal(planWorksheetCheck({ message: 'Which of these people where Status is Active have an Emergency Contact document filed by Relay?', worksheet: scope }, undefined)?.kind, 'notice');
});
