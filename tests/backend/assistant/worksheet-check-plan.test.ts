import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { AssistantWorksheetScope } from '../../../src/models/dashboard/assistant.js';
import { createCheckMemory, type CheckMemory, type CheckPlan, planWorksheetCheck } from '../../../src/backend/assistant/worksheet-check-plan.js';
import { renderWorksheetCheck, stoppedCheckReply } from '../../../src/backend/assistant/worksheet-check-reply.js';
import { NAMED_CHECKS, NOTICE_CHECKS, OPEN_SHEET_CHECKS, ORDINARY_QUESTIONS } from '../../support/fixtures/worksheet-check-phrasings.js';

const DOCUMENT = 'emergency-contact' as const;
const earlier: AssistantWorksheetScope = { kind: 'selected', libraryId: 'fixture-library', sheetId: 'sheet-a', version: 1, rowIds: ['row-a'] };
const open: AssistantWorksheetScope = { kind: 'sheet', libraryId: 'fixture-library', sheetId: 'sheet-b', version: 1, rowIds: ['row-b1', 'row-b2'] };
const pending: CheckMemory = { scope: earlier, details: { document: DOCUMENT, source: undefined }, pending: true };
const completed: CheckMemory = { scope: earlier, details: { document: DOCUMENT, source: 'onbase-presence' }, pending: false, result: {
  checkedAt: '2030-01-01T00:00:00.000Z', outcome: { source: 'onbase-presence', rows: [], invalid: [], worksheet: 1,
    sourceRows: 1, worksheetName: 'Roster sheet', workbookName: 'Roster book', stopped: false, startRefusal: undefined, stopUnconfirmed: 0 },
} };

const onOpen = (source: 'relay-filing' | 'onbase-presence' | undefined): CheckPlan => ({ kind: 'scoped', scope: open, details: { document: DOCUMENT, source } });
const onEarlier = (source: 'relay-filing' | 'onbase-presence'): CheckPlan => ({ kind: 'scoped', scope: earlier, details: { document: DOCUMENT, source } });

type Outcome = CheckPlan | 'model' | 'open the sheet' | 'changed' | 'unclear';
const NOTICES = [['open the sheet', /^Open the sheet in Spreadsheets/u], ['changed', /^The rows shown in the sheet changed/u], ['unclear', /^I started no check/u]] as const;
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

it.each(NAMED_CHECKS)('uses the workbook named in %s and never the open sheet', (message, worksheet, source) => {
  const intent = { title: 'payroll roster', worksheet, source, filter: undefined };
  assert.deepEqual(outcomes(message), named(intent));
});

it.each([
  ['rows 3 to 7', 'rows 3 to 7'], ['row 5', 'row 5'], ['the first 5 rows', 'first 5 rows'], ['the highlighted rows', 'highlighted rows'],
  ['the visible rows', 'visible rows'], ['Employees', 'employees'], ['People', 'people'], ['Jane Doe', 'jane doe'], ['these people except Jane Doe', 'these people except jane doe'],
])('looks for a workbook called %s and never uses the open sheet', (target, title) => {
  const intent = { title, worksheet: undefined, source: 'onbase-presence' as const, filter: undefined };
  const message = `Check ${target} for emergency contact documents on file`;
  assert.deepEqual(outcomes(message), named(intent));
});

it.each(NOTICE_CHECKS)('starts nothing for the condition in %s', message => {
  assert.deepEqual(outcomes(message), everywhere('unclear'));
});

it.each(ORDINARY_QUESTIONS)('leaves %s to the model in every chat', message => {
  assert.deepEqual(outcomes(message), everywhere('model'));
  assert.equal(outcome(message, open, pending), 'model');
});

it.each(OPEN_SHEET_CHECKS)('reads %s against the open sheet only', (message, source) => {
  assert.deepEqual(outcomes(message), needsSheet(onOpen(source)));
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
    assert.deepEqual(outcome(message, worksheet, { ...pending, details: { document: undefined, source: undefined } }),
      message.startsWith('Emergency') ? onEarlier(source) : { kind: 'scoped', scope: earlier, details: { document: undefined, source } });
  }
});

it('never uses the original rows for a full question while an answer is pending', () => {
  const message = 'Which of these people have emergency contact documents filed by Relay?';
  assert.deepEqual(outcome(message, open, pending), onOpen('relay-filing'));
  assert.equal(outcome(message, undefined, pending), 'open the sheet');
});

it.each(['OnBase', 'In OnBase'])('counts %s alone only while a question is pending', message => {
  assert.equal(outcome(message, open, completed), 'model');
  assert.deepEqual(outcome(message, open, pending), onEarlier('onbase-presence'));
});

const proposed: CheckMemory = { ...pending, details: { document: DOCUMENT, source: 'relay-filing' }, proposal: { replyId: 'reply-1', capture: open } };
const answer = (message: string, worksheet?: AssistantWorksheetScope, memory: CheckMemory = proposed, answerable = true) =>
  planWorksheetCheck({ message, worksheet }, memory, answerable);
const confirmed = { ...onEarlier('relay-filing'), kind: 'confirmed' };

it('starts exactly the proposed rows and source for a plain yes', () => {
  for (const message of ['yes', 'Yes.', ' YES! ']) {
    for (const worksheet of [undefined, open, earlier]) assert.deepEqual(answer(message, worksheet), confirmed);
  }
});

it.each(['Yes please', 'Yes, but only Jane Doe', 'yes and export it', 'Yes, file it', 'Go ahead', 'Approve'])('shows the same proposal again for %s', message => {
  assert.deepEqual(answer(message, open), onEarlier('relay-filing'));
});

it.each([
  ['another sheet', { ...open, sheetId: 'sheet-c' }], ['other rows', { ...open, rowIds: ['row-b1'] }], ['a later version', { ...open, version: 2 }],
] as const)('refuses a yes sent with %s', (_change, worksheet) => {
  for (const message of ['yes', 'yes please']) {
    const plan = answer(message, { ...worksheet, rowIds: [...worksheet.rowIds] });
    assert.ok(plan?.kind === 'notice');
    assert.match(plan.text, /changed after I asked, so I checked nothing/u);
  }
});

it('keeps a named workbook proposal whichever sheet is open', () => {
  const memory: CheckMemory = { ...proposed, proposal: { replyId: 'reply-1', capture: 'named' } };
  for (const worksheet of [undefined, open]) assert.deepEqual(answer('yes', worksheet, memory), confirmed);
});

it('starts nothing for a yes that does not answer the visible proposal', () => {
  assert.equal(answer('yes', open, proposed, false), undefined);
  for (const memory of [pending, completed]) assert.equal(answer('yes', open, memory), undefined);
});

it('replaces the proposal when the source or the rows change', () => {
  assert.deepEqual(answer('Currently on file', open), onEarlier('onbase-presence'));
  assert.deepEqual(answer('Yes, currently on file', open), onEarlier('onbase-presence'));
  assert.deepEqual(answer('Which of these people have emergency contact documents on file?', open), onOpen('onbase-presence'));
  assert.equal(answer('What can Relay do?', open), undefined);
});

it('keeps the finished result for follow-ups while a new check waits for a yes', () => {
  const checks = createCheckMemory(), owner = { profileId: 'fixture-profile', epoch: 1 };
  checks.retain('chat', owner, completed);
  checks.retain('chat', owner, proposed);
  const memory = checks.read('chat', owner);
  assert.deepEqual(answer('Export the results', open, memory), { kind: 'follow-up', question: 'export', result: completed.result });
  assert.equal(checks.read('chat', { ...owner, epoch: 2 }), undefined);
});

it.each([
  ['waiting', 'ASSISTANT_RESPONSE_FAILED', undefined, 'The check did not start. Ask again to get a new proposal.'],
  ['waiting', 'ASSISTANT_ACCOUNT_EXPIRED', undefined, 'The check did not start. Ask again to get a new proposal. Reconnect ChatGPT to use the assistant.'],
  ['waiting', 'ASSISTANT_USAGE_LIMIT', 'Try again at noon.', 'The check did not start. Ask again to get a new proposal. Try again at noon.'],
  ['waiting', 'ASSISTANT_CHAT_FULL', undefined, 'The check did not start. Ask again to get a new proposal. This chat is too long. Start a new chat.'],
  ['waiting', 'ASSISTANT_ATTACHMENT_TOO_LARGE', undefined, 'The check did not start. Ask again to get a new proposal. This file is too large to attach.'],
  ['checking', 'ASSISTANT_UNAVAILABLE', undefined, 'The check stopped before it finished. Ask again to get a new proposal.'],
  ['lookups', 'ASSISTANT_CANCELLED', undefined, 'The check stopped before it finished. Some lookups may have run. See Sessions.'],
] as const)('says what a %s check did after %s with detail %s', (stage, reason, detail, text) => {
  assert.equal(stoppedCheckReply(stage, reason, detail).modelText, text);
});

it.each([
  { count: 1, checked: 'Stopped. Checked 0 of 1 employee from 1 row in worksheet 1', stop: 'Stop not confirmed for 1 run.' },
  { count: 2, checked: 'Stopped. Checked 0 of 2 employees from 2 rows in worksheet 1', stop: 'Stop not confirmed for 2 runs.' },
])('counts $count people, rows and runs in the right number', ({ count, checked, stop }) => {
  const rows = Array.from({ length: count }, (_, index) => ({ eid: `1010101${String(index)}`, rows: [], state: 'unchecked' as const }));
  const reply = renderWorksheetCheck({ source: 'onbase-presence', rows, invalid: [], worksheet: 1, sourceRows: count, worksheetName: 'Roster sheet', workbookName: 'Roster book',
    stopped: true, startRefusal: undefined, stopUnconfirmed: count });
  assert.ok(reply.modelText.startsWith(checked));
  assert.ok(reply.modelText.endsWith(stop));
});
