import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { AssistantWorksheetScope } from '../../../src/models/dashboard/assistant.js';
import { type CheckMemory, type CheckPlan, planWorksheetCheck } from '../../../src/backend/assistant/worksheet-check-plan.js';

const DOCUMENT = 'emergency-contact' as const;
const earlier: AssistantWorksheetScope = { kind: 'selected', libraryId: 'fixture-library', sheetId: 'sheet-a', version: 1, rowIds: ['row-a'] };
const open: AssistantWorksheetScope = { kind: 'sheet', libraryId: 'fixture-library', sheetId: 'sheet-b', version: 1, rowIds: ['row-b1', 'row-b2'] };
const pending: CheckMemory = { scope: earlier, details: { document: DOCUMENT, source: undefined } };
const completed: CheckMemory = { scope: earlier, details: { document: DOCUMENT, source: 'onbase-presence' }, result: {
  checkedAt: '2030-01-01T00:00:00.000Z', outcome: { source: 'onbase-presence', rows: [], invalid: [], worksheet: 1,
    sourceRows: 1, worksheetName: 'Roster sheet', workbookName: 'Roster book', stopped: false, startRefusal: undefined, stopUnconfirmed: 0 },
} };

const onOpen = (source: 'relay-filing' | 'onbase-presence' | undefined): CheckPlan => ({ kind: 'scoped', scope: open, details: { document: DOCUMENT, source } });
const onEarlier = (source: 'relay-filing' | 'onbase-presence'): CheckPlan => ({ kind: 'scoped', scope: earlier, details: { document: DOCUMENT, source } });

type Outcome = CheckPlan | 'model' | 'open the sheet' | 'mismatch' | 'unclear';
const NOTICES = [['open the sheet', /^Open the sheet in Spreadsheets/u], ['mismatch', /^The captured rows do not match/u], ['unclear', /^I started no check/u]] as const;
function outcome(message: string, worksheet?: AssistantWorksheetScope, memory?: CheckMemory): Outcome {
  const plan = planWorksheetCheck({ message, worksheet }, memory);
  if (plan === undefined) return 'model';
  if (plan.kind !== 'notice') return plan;
  const notice = NOTICES.find(([, pattern]) => pattern.test(plan.text));
  assert.ok(notice);
  return notice[0];
}

const outcomes = (message: string) => ({
  newChat: outcome(message, open), newChatNoSheet: outcome(message),
  afterCheck: outcome(message, open, completed), afterCheckNoSheet: outcome(message, undefined, completed),
});
const everywhere = (expected: Outcome) => ({ newChat: expected, newChatNoSheet: expected, afterCheck: expected, afterCheckNoSheet: expected });
const named = (intent: Extract<CheckPlan, { kind: 'named' }>['intent']) => ({ newChat: { kind: 'named', intent, scope: open }, newChatNoSheet: { kind: 'named', intent, scope: undefined },
  afterCheck: { kind: 'named', intent, scope: open }, afterCheckNoSheet: { kind: 'named', intent, scope: undefined } });
const needsSheet = (expected: Outcome, without: Outcome = 'open the sheet') =>
  ({ newChat: expected, newChatNoSheet: without, afterCheck: expected, afterCheckNoSheet: without });

it.each([
  ['Check the Payroll Roster for Emergency Contact documents on file', undefined, 'onbase-presence'],
  ['Check the Payroll Roster for Emergency Contact documents currently on file', undefined, 'onbase-presence'],
  ['Check the Payroll Roster for Emergency Contact documents currently on file in OnBase', undefined, 'onbase-presence'],
  ['Check Payroll Roster for emergency contacts in OnBase', undefined, 'onbase-presence'],
  ['Verify the Payroll Roster for Emergency Contact documents in OnBase', undefined, 'onbase-presence'],
  ['Check Payroll Roster worksheet 2 for Emergency Contact documents currently on file', 2, 'onbase-presence'],
  ['Please confirm the Payroll Roster for Emergency Contact forms filed by Relay.', undefined, 'relay-filing'],
  ['Check the Payroll Roster for Emergency Contact documents', undefined, undefined],
  ['Check the Payroll Roster for Emergency Contact documents filed by Relay and in OnBase', undefined, undefined],
] as const)('uses the workbook named in %s and never the open sheet', (message, worksheet, source) => {
  const intent = { title: 'payroll roster', worksheet, source, filter: undefined };
  assert.deepEqual(outcomes(message), named(intent));
});

it.each([
  ['rows 3 to 7', 'rows 3 to 7'], ['row 5', 'row 5'], ['the first 5 rows', 'first 5 rows'], ['the highlighted rows', 'highlighted rows'],
  ['the visible rows', 'visible rows'], ['Jane Doe', 'jane doe'], ['these people except Jane Doe', 'these people except jane doe'],
])('looks for a workbook called %s and never uses the open sheet', (target, title) => {
  const intent = { title, worksheet: undefined, source: 'onbase-presence' as const, filter: undefined };
  const message = `Check ${target} for emergency contact documents on file`;
  assert.deepEqual(outcomes(message), named(intent));
});

it.each([
  'Which of these hired in May have emergency contact documents on file?',
  'Who in Finance has an emergency contact document on file?',
  'Which active employees have emergency contact documents on file?',
  'Do both sheets have emergency contact documents on file?',
  'Which people hired in May have emergency contact documents on file?',
  'Which people in the Payroll Roster have emergency contact documents on file?',
  'Which people not in this sheet have emergency contact documents on file?',
  'Do these people, including Jane Doe, have emergency contact documents on file?',
  'Check emergency contact documents for Jane Doe in OnBase',
  'Check emergency contact documents for 10000001 in OnBase',
  'Check the Payroll Roster for Emergency Contact documents for Jane Doe',
])('starts nothing for the condition in %s', message => {
  assert.deepEqual(outcomes(message), everywhere('unclear'));
});

it.each([
  'Does Jane Doe have an emergency contact document on file?',
  'Does 10000001 have an emergency contact form on file in OnBase?',
  'Why are emergency contact documents not on file in OnBase?',
  'Which emergency contact documents need review?',
  'Which emergency contact forms failed today?',
  'Delete these emergency contact files',
  'How many emergency contact documents were uploaded last week?',
  'Why was the emergency contact document filed twice?',
  'How do I check emergency contact documents for this sheet?',
  'What is an emergency contact document?',
  'Which workflow files emergency contact documents?',
  'Who handles emergency contact documents?',
  'Check the Emergency Contact run that failed',
  'Check the Payroll Roster for emergency contact phone numbers',
])('leaves %s to the model in every chat', message => {
  assert.deepEqual(outcomes(message), everywhere('model'));
  assert.equal(outcome(message, open, pending), 'model');
});

it.each([
  ["Which people don't have emergency contact documents on file?", 'onbase-presence'],
  ['Which people do not have emergency contact documents on file?', 'onbase-presence'],
  ['Which people already have emergency contact documents on file?', 'onbase-presence'],
  ['Can you check if these people have emergency contact forms in OnBase?', 'onbase-presence'],
  ['Are the emergency contact forms for these people uploaded?', undefined],
  ['Do these people still need emergency contact documents in OnBase?', 'onbase-presence'],
  ['Do these employees already have emergency contact documents in OnBase?', 'onbase-presence'],
  ['Which of these people have emergency contact forms on file?', 'onbase-presence'],
  ['Who is missing an emergency contact form?', undefined],
  ["Who doesn't have an emergency contact form on file?", 'onbase-presence'],
  ['Check this sheet for emergency contact documents', undefined],
  ['Have we uploaded emergency contact documents for these rows?', 'relay-filing'],
  ['Check whether everyone has an emergency contact document on file', 'onbase-presence'],
  ['Did Relay file emergency contacts for these employees?', 'relay-filing'],
  ['Check emergency contacts for this sheet', undefined],
  ['Check every row for emergency contact documents in OnBase', 'onbase-presence'],
  ['Check OnBase for emergency contact documents for these people', 'onbase-presence'],
  ['Which of these have emergency contact documents filed by Relay and in OnBase?', undefined],
  ['Which of these have emergency contact documents filed by Relay but not in OnBase?', undefined],
  ['Which of these have emergency contact documents filed by Relay and missing from OnBase?', undefined],
  ['Which of these have emergency contact documents filed by Relay and currently on file?', undefined],
  ['Which of these have emergency contact documents uploaded by Relay in OnBase?', 'relay-filing'],
] as const)('reads %s against the open sheet only', (message, source) => {
  assert.deepEqual(outcomes(message), needsSheet(onOpen(source)));
});

it.each([
  'Check the selected people for emergency contact documents currently on file',
  'Check all 11 rows for emergency contact documents in OnBase',
  'Does this person have an emergency contact document on file?',
])('asks for a matching capture for %s in every chat', message => {
  assert.deepEqual(outcomes(message), needsSheet('mismatch'));
});

it('says which document it can check when these people are asked about another one', () => {
  const question: CheckPlan = { kind: 'scoped', scope: open, details: { document: undefined, source: 'onbase-presence' } };
  assert.deepEqual(outcomes('Do these people have I-9 forms on file?'), needsSheet(question, 'model'));
});

it.each([
  ['Who is missing?', 'not-found'], ['Export the results', 'export'],
  ['Which rows were skipped?', 'invalid'], ['Which of these rows were skipped?', 'invalid'],
] as const)('answers %s from the earlier result', (message, question) => {
  assert.ok(completed.result);
  const followUp: CheckPlan = { kind: 'follow-up', question, result: completed.result };
  assert.deepEqual(outcomes(message), { newChat: 'model', newChatNoSheet: 'model', afterCheck: followUp, afterCheckNoSheet: followUp });
});

it.each(['Are they currently on file?', 'Check these again', 'Check these again in OnBase', "Check if they're on file in OnBase"])('repeats the earlier check for %s', message => {
  assert.deepEqual(outcomes(message), { newChat: 'model', newChatNoSheet: 'model', afterCheck: onOpen('onbase-presence'), afterCheckNoSheet: onEarlier('onbase-presence') });
});

it.each([
  ['Filed by Relay', 'relay-filing'],
  ['The ones filed by Relay', 'relay-filing'],
  ['Yes, filed by Relay', 'relay-filing'],
  ['On file in OnBase please', 'onbase-presence'],
  ['Currently on file', 'onbase-presence'],
  ['Emergency Contact documents filed by Relay', 'relay-filing'],
  ['Emergency Contact documents currently on file', 'onbase-presence'],
] as const)('keeps the original rows for the pending answer %s', (message, source) => {
  for (const worksheet of [open, undefined]) {
    assert.deepEqual(outcome(message, worksheet, pending), onEarlier(source));
    assert.deepEqual(outcome(message, worksheet, { scope: earlier, details: { document: undefined, source: undefined } }),
      message.startsWith('Emergency') ? onEarlier(source) : { kind: 'scoped', scope: earlier, details: { document: undefined, source } });
  }
});

it('never uses the original rows for a full question while an answer is pending', () => {
  const message = 'Which of these people have emergency contact documents filed by Relay?';
  assert.deepEqual(outcome(message, open, pending), onOpen('relay-filing'));
  assert.equal(outcome(message, undefined, pending), 'open the sheet');
});
