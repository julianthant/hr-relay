import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { z } from "zod";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { captureNamedCheck } from "../../../../../src/backend/assistant/worksheet-check-scope.js";
import { type CheckMemory, planWorksheetCheck } from "../../../../../src/backend/assistant/worksheet-check-plan.js";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import { prepareWorksheetCheck, type WorksheetCheckPorts } from "../../../../../src/backend/assistant/worksheet-check.js";
import { createWorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { replyText } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantAcceptedTurnSchema, AssistantM1RequestSchema, AssistantM1RespondEnvelopeSchema, AssistantReplyPartsSchema,
  type AssistantWorksheetScope } from "../../../../../src/models/dashboard/assistant.js";
import { RunRecordSchema, type RunRecord } from "../../../../../src/models/run/record.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { NAMED_CHECKS, NOTICE_CHECKS, OPEN_SHEET_CHECKS, ORDINARY_QUESTIONS } from "../../../../support/fixtures/worksheet-check-phrasings.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { unexpectedWorkbookSync } from "../../../../support/helpers/backend/workbook-sync.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const NAME = 'Fixture roster', LOOKUP = 'onbase-lookup';
const eid = (index: number) => String(10_990_000 + index);
const filed = `Check the ${NAME} for Emergency Contact documents filed by Relay`;
const SOURCE_QUESTION = 'Do you want Emergency Contact documents filed by Relay, or the ones currently on file in OnBase? Answer "filed by Relay" or "currently on file".';
const LookupInput = z.strictObject({ emplId: z.string() });
const unusedRuns: WorksheetCheckPorts['runs'] = { read: () => assert.fail(), result: () => assert.fail(), observe: () => assert.fail(), cancel: async () => assert.fail() };

function fixtureRoster({ context, clock }: ServedAssistantFixture, sheets: readonly (readonly (readonly string[])[])[]) {
  const library = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: context.database.authority.workbooks, clock });
  const fields = ['eid', 'fullName'], headers = ['Employee ID', 'Full Name'];
  const type = library.putType({ id: 'fixture-roster', name: NAME, keyFieldId: 'eid', fields, defaultWorkbookId: null });
  const row = (values: readonly string[]) => ({ id: randomUUID(), cells: values.map(value => ({ value })) });
  const workbook = library.create({ name: NAME, themes: [], hasFormulas: false, sheets: sheets.map((data, index) => ({ id: randomUUID(), name: `Roster ${String(index + 1)}`, width: 2,
    hidden: [], columnBindings: fields.map((fieldId, column) => ({ id: randomUUID(), sourceColumn: column, sourceHeader: headers[column], fieldId, basis: 'header' })),
    rows: [row(headers), ...data.map(values => row(values))],
  })) });
  const entry = library.catalog().find(candidate => candidate.libraryId === workbook.libraryId);
  assert.ok(entry);
  library.localLibraryAction(entry.libraryId, { operationId: randomUUID(), expectedRevision: entry.state.revision, expectedVersion: entry.version,
    change: { kind: 'metadata', metadata: { typeId: type.id, sharePoint: null } } }, clock.now().toISOString());
  const expected = library.read(entry.libraryId), journal = library.journal(entry.libraryId);
  return { library, libraryId: entry.libraryId, unchanged() {
    assert.deepEqual(library.read(entry.libraryId), expected);
    assert.deepEqual(library.journal(entry.libraryId), journal);
  } };
}

function prepare(ports: WorksheetCheckPorts, message: string, references: ReturnType<typeof createAssistantReferenceTable>) {
  const request = AssistantM1RequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), expectedRevision: 1, message });
  let memory: CheckMemory | undefined;
  const chat = { retain(next: CheckMemory) { memory = next; } };
  const proposal = prepareWorksheetCheck(ports, planWorksheetCheck(captureNamedCheck(ports.workbooks, request), undefined), references, chat);
  if (proposal === undefined || !("rendered" in proposal)) return proposal;
  proposal.rendered("reply-1");
  return prepareWorksheetCheck(ports, planWorksheetCheck({ message: "yes" }, memory, true), references, chat);
}

function lookupRun(emplId: string, workflow: string): RunRecord {
  const base = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
  return RunRecordSchema.parse({ ...base, envelope: { ...base.envelope, workflow }, input: { ...base.input, parsed: { ...base.input.parsed, value: { emplId } } } });
}

function checkTurn({ clock }: ServedAssistantFixture) {
  const accepted = AssistantAcceptedTurnSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), ordinal: 1,
    acceptedRevision: 2, acceptedAt: clock.now().toISOString(), profileId: randomUUID(), epoch: 1, proposalAnswer: null });
  return { accepted, start: undefined, signal: new AbortController().signal, stopped: () => false, assertOwner() {}, assertCurrent() {}, progress() {} };
}

function presenceSource(admittedWorkflow: string) {
  const records = new Map<string, RunRecord>(), listeners = new Map<string, () => void>();
  const results = new Map<string, 'found' | 'not-found' | 'uncertain'>(), cancelled: string[] = [], waves: string[][] = [];
  const settle = (id: string, outcome: 'done' | 'failed' | 'cancelled') => {
    const run = records.get(id);
    assert.ok(run);
    records.set(id, { ...run, version: PositiveIntSchema.parse(run.version + 1), lifecycle: { state: 'terminal', outcome, endedAt: run.updatedAt } });
    listeners.get(id)?.();
  };
  const source: NonNullable<WorksheetCheckPorts['presence']> = { workflowId: LOOKUP, entry: value => value,
    admittedEid(run) {
      const input = LookupInput.safeParse(run.input.parsed.value);
      return input.success ? input.data.emplId : undefined;
    },
    runs: {
      read: id => records.get(id),
      result(id) {
        const state = results.get(id);
        return state === undefined ? null : { state };
      },
      observe(id, listener) {
        listeners.set(id, listener);
        return () => { listeners.delete(id); };
      },
      async cancel(run) {
        cancelled.push(run.envelope.runId);
        settle(run.envelope.runId, 'cancelled');
        return true;
      },
    } };
  const start = vi.fn(async (_turn: unknown, request: Readonly<{ workflowId: string; entries: readonly string[] }>, options: Readonly<{ approvalMode: string }>) => {
    assert.deepEqual([request.workflowId, options.approvalMode], [LOOKUP, 'ask']);
    const admitted = request.entries.map(emplId => lookupRun(emplId, admittedWorkflow));
    for (const run of admitted) records.set(run.envelope.runId, run);
    waves.push(admitted.map(run => run.envelope.runId));
    return admitted;
  });
  return { source, start, settle, results, listeners, cancelled, waves };
}

it('answers a worksheet check from Relay filing records with only the workbook reference sent to the model', async () => {
  await withServedAssistant(async fixture => {
    const { transport, context, origin } = fixture;
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two'], [eid(0), 'Fixtureworker, One']]]);
    let calls = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw new Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), outbound = JSON.stringify(request);
      assert.doesNotMatch(outbound, /1099000|Fixtureworker|Fixture roster|Roster 1/u);
      assert.equal(outbound.includes('"name":"start_session"'), true);
      assert.equal(outbound.includes('"name":"read_spreadsheets"'), false);
      const reference = /\[\[S[1-9]\d*\.g[1-9]\d*\]\]/u.exec(outbound)?.[0];
      assert.ok(reference);
      calls++;
      const output = [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'worksheet_check',
        arguments: JSON.stringify({ workflow: 'worksheet-check', entries: [reference] }), status: 'completed' }];
      return new Response(completedResponseStream(output, request.model, 'resp_worksheet'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const sessions = context.database.authority.runSessions.list();
    const chat = await openChat(clientDoor(createDashboardClient({ baseUrl: origin })));
    assert.equal(replyText(await chat({ message: filed })), 'Check 2 people (3 rows) in worksheet Roster 1 of workbook Fixture roster for Emergency Contact documents filed by Relay? Reply yes to start.');
    assert.equal(calls, 0);
    assert.equal(replyText(await chat({ message: 'yes' })), [
      "Checked 2 employees from 3 rows in worksheet 1 against Relay's retained Emergency Contact filing run history (all available dates).",
      'Worksheet Roster 1 in workbook Fixture roster.', '0 filed by Relay.', '2 with no verified Relay upload in retained runs.',
      `EID ${eid(0)} · worksheet 1 data row 1, worksheet 1 data row 3`, `EID ${eid(1)} · worksheet 1 data row 2`,
      'Earlier or deleted runs may be unavailable. A missing verified Relay upload does not show that OnBase lacks the document.',
    ].join('\n'));
    assert.equal(calls, 1);
    assert.deepEqual(context.database.authority.runSessions.list(), sessions);
    roster.unchanged();
  });
});

it('asks for the evidence source, the worksheet or the workbook before any model call', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']], [[eid(1), 'Fixtureworker, Two']]]);
    fixture.transport.setResponse(() => { throw new Error('no model call expected'); });
    const door = clientDoor(createDashboardClient({ baseUrl: fixture.origin }));
    for (const [message, text] of [
      [`Check the ${NAME} worksheet 1 for Emergency Contact documents`, SOURCE_QUESTION],
      [filed, 'This workbook has 2 worksheets. Ask again with the worksheet number, such as "worksheet 2".'],
      [`Check the ${NAME} worksheet 3 for Emergency Contact documents filed by Relay`, 'This workbook has 2 worksheets and no worksheet 3.'],
      ['Check the Missing roster for Emergency Contact forms uploaded by Relay.', "I couldn't find that workbook in the Spreadsheets library."],
    ] as const) assert.deepEqual(await send(door, { message }), { state: 'answered', text });
    roster.unchanged();
  });
});

it('checks each employee once, applies the worksheet filter and separates uncertain, failed and invalid rows', async () => {
  await withServedAssistant(async fixture => {
    const keep = (index: number) => [eid(index), 'Keep'];
    const roster = fixtureRoster(fixture, [[[eid(9), 'Keep']], [keep(0), keep(1), keep(2), keep(3), keep(0), ['not-an-id', 'Keep'], [eid(4), 'Drop']]]);
    const run = lookupRun(eid(1), 'onbase'), requested: string[][] = [];
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns,
      filings(eids) {
        requested.push([...eids]);
        return new Map((['found', 'uncertain', 'failed'] as const).map((state, index) => [eid(index + 1), { state, run }] as const));
      } };
    const message = `Check the ${NAME} worksheet 2 where Full Name is Keep for Emergency Contact documents filed by Relay`;
    const references = createAssistantReferenceTable(1), other = references.issue('S', randomUUID(), 'Other workbook');
    const check = prepare(ports, message, references), turn = checkTurn(fixture);
    assert.ok(check && 'execute' in check);
    const token = references.issue('S', roster.libraryId, NAME);
    await assert.rejects(check.execute({ workflow: 'worksheet-check', entries: [other] }, turn), /ASSISTANT_PROPOSAL_REFUSED/u);
    await assert.rejects(check.execute({ workflow: 'separations-cross-check', entries: [token] }, turn), /ASSISTANT_PROPOSAL_REFUSED/u);
    assert.deepEqual(requested, []);
    const reply = await check.execute({ workflow: 'worksheet-check', entries: [token] }, turn);
    assert.equal(reply.modelText, "Checked 4 employees from 6 rows in worksheet 2 against Relay's retained Emergency Contact filing run history (all available dates). "
      + '1 filed by Relay. 1 with no verified Relay upload in retained runs. 1 uncertain. 1 failed. 1 skipped.');
    assert.doesNotMatch(reply.modelText, /1099|Keep|not-an-id/u);
    assert.deepEqual(requested, [[eid(0), eid(1), eid(2), eid(3)]]);
    const items = AssistantReplyPartsSchema.parse(reply.parts).flatMap(part => part.kind === 'bullets' ? part.items : []);
    assert.deepEqual(items.map(item => item.map(inline => inline.kind === 'bold' || inline.kind === 'plain' ? inline.text : inline.kind)), [
      [`EID ${eid(0)}`, ' · worksheet 2 data row 1, worksheet 2 data row 5'],
      [`EID ${eid(2)}`, ' · worksheet 2 data row 3', ' · ', 'link'],
      [`EID ${eid(3)}`, ' · worksheet 2 data row 4', ' · ', 'link'],
    ]);
    assert.match(JSON.stringify(reply.parts), /Skipped rows without a valid Employee ID: worksheet 2 data row 6\./u);
    const unmapped = prepare(ports, message.replace('Full Name', 'Status'), references);
    assert.ok(unmapped && 'modelText' in unmapped);
    assert.match(unmapped.modelText, /one mapped column with that header/u);
    roster.unchanged();
  });
});

it('reads document presence in waves of 20 and keeps failed and unchecked employees apart after Stop', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [Array.from({ length: 22 }, (_, index) => [eid(index), 'Fixtureworker, Sample'])]);
    const presence = presenceSource(LOOKUP), controller = new AbortController(), stop = Symbol('operator-stop'), progress: unknown[] = [];
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source };
    const references = createAssistantReferenceTable(1);
    const check = prepare(ports, `Check the ${NAME} for Emergency Contact documents in OnBase`, references);
    assert.ok(check && 'execute' in check);
    const base = checkTurn(fixture);
    const turn: Parameters<typeof check.execute>[1] = { ...base, start: presence.start, signal: controller.signal,
      stopped: () => controller.signal.reason === stop, progress(read) { progress.push(read?.()); } };
    const pending = check.execute({ workflow: 'worksheet-check', entries: [references.issue('S', roster.libraryId, NAME)] }, turn);
    await vi.waitFor(() => assert.equal(presence.listeners.size, 20));
    presence.waves[0].forEach((id, index) => {
      if (index !== 3 && index !== 4) presence.results.set(id, index === 1 ? 'not-found' : index === 2 ? 'uncertain' : 'found');
      presence.settle(id, index === 4 ? 'failed' : 'done');
    });
    await vi.waitFor(() => assert.equal(presence.listeners.size, 2));
    controller.abort(stop);
    const reply = await pending;
    assert.equal(reply.modelText, 'Stopped. Checked 20 of 22 employees from 22 rows in worksheet 1 against Emergency Contact documents in OnBase. '
      + '16 on file in OnBase. 1 not on file in OnBase. 1 uncertain. 2 failed. 0 skipped.');
    assert.deepEqual(presence.waves.map(wave => wave.length), [20, 2]);
    assert.deepEqual(presence.cancelled, presence.waves[1]);
    assert.deepEqual(progress[0], { messageId: base.accepted.messageId, completed: 0, total: 22, stopping: false, label: 'Worksheet check · Emergency Contact' });
    assert.equal(progress.at(-1), undefined);
    const text = JSON.stringify(AssistantReplyPartsSchema.parse(reply.parts));
    assert.match(text, /2 failed to check\./u);
    assert.match(text, /2 unchecked\./u);
    roster.unchanged();
  });
});

it('explains why a busy lookup can leave its wave and later rows unchecked', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [Array.from({ length: 21 }, (_, index) => [eid(index), 'Synthetic row'])]);
    const presence = presenceSource(LOOKUP);
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source };
    const references = createAssistantReferenceTable(1);
    const check = prepare(ports, `Check the ${NAME} for Emergency Contact documents in OnBase`, references);
    assert.ok(check && 'execute' in check);
    const start = vi.fn(async (_accepted: unknown, { entries }: { entries: readonly string[] }) => {
      assert.equal(entries.length, 20);
      assert.ok(entries.includes(eid(0)));
      throw new AssistantToolRefusal('ASSISTANT_PROPOSAL_REFUSED');
    });
    const token = references.issue('S', roster.libraryId, NAME);
    const reply = await check.execute({ workflow: 'worksheet-check', entries: [token] }, { ...checkTurn(fixture), start });
    assert.equal(start.mock.calls.length, 1);
    const rendered = JSON.stringify(reply.parts);
    assert.match(rendered, /21 unchecked/u);
    assert.match(rendered, /one person already has a lookup running.*that group and any later groups remain unchecked/u);
    roster.unchanged();
  });
});

it('refuses a presence run that was not admitted as the read-only lookup workflow', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']]]), presence = presenceSource('onbase');
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source };
    const references = createAssistantReferenceTable(1);
    const check = prepare(ports, `Check the ${NAME} for Emergency Contact documents in OnBase`, references);
    assert.ok(check && 'execute' in check);
    await assert.rejects(check.execute({ workflow: 'worksheet-check', entries: [references.issue('S', roster.libraryId, NAME)] },
      { ...checkTurn(fixture), start: presence.start }), /ASSISTANT_READ_UNAVAILABLE/u);
    assert.equal(presence.listeners.size, 0);
    roster.unchanged();
  });
});

function captured({ library, libraryId }: ReturnType<typeof fixtureRoster>, rows: readonly number[]): AssistantWorksheetScope {
  const { version, workbook: { sheets: [sheet] } } = library.read(libraryId);
  return { kind: 'selected', libraryId, sheetId: sheet.id, version, rowIds: rows.map(index => sheet.rows[index].id) };
}

async function openChat(door: ReturnType<typeof clientDoor>) {
  const conversationId = randomUUID();
  let expectedRevision = 1;
  await door.history({ operation: 'create', conversationId, title: 'Chat' });
  return async (input: Readonly<{ message: string; worksheet?: AssistantWorksheetScope }>) => {
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await door.respond({ conversationId, expectedRevision, messageId: randomUUID(), ...input }));
    assert.ok(envelope.kind === 'result' && envelope.receipt !== undefined && envelope.result.state === 'answered');
    expectedRevision = envelope.receipt.revision;
    return envelope.result.reply.parts;
  };
}

it.each([
  ['the', 1, 'on file', 'onbase-presence'], ['the', 1, 'currently on file', 'onbase-presence'], ['the', 1, 'currently on file in OnBase', 'onbase-presence'],
  ['', 1, 'in OnBase', 'onbase-presence'], ['the', 1, 'filed by Relay', 'relay-filing'], ['', 2, 'currently on file', 'onbase-presence'],
] as const)('checks the named workbook while another sheet is open: %s worksheet %i, %s', async (article, worksheetNumber, ending, source) => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two']], [[eid(2), 'Fixtureworker, Three']]]);
    const { version, workbook } = roster.library.read(roster.libraryId), sheet = workbook.sheets[worksheetNumber - 1];
    const open: AssistantWorksheetScope = { kind: 'sheet', libraryId: randomUUID(), sheetId: randomUUID(), version: 1, rowIds: [randomUUID()] };
    for (const [verb, documents] of [['Check', 'Emergency Contact documents'], ['Verify', 'emergency contacts']]) {
      const message = `${verb} ${article} ${NAME} worksheet ${String(worksheetNumber)} for ${documents} ${ending}`;
      const request = AssistantM1RequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), expectedRevision: 1, message, worksheet: open });
      const plan = planWorksheetCheck(captureNamedCheck(() => roster.library, request), undefined);
      assert.ok(plan?.kind === 'named');
      assert.deepEqual(plan.scope, { kind: 'sheet', libraryId: roster.libraryId, sheetId: sheet.id, version, rowIds: sheet.rows.slice(1).map(row => row.id) });
      assert.equal(plan.intent.source, source);
    }
    roster.unchanged();
  });
});

it('answers a target outside the library with a notice while another sheet is open', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']]]), worksheet = captured(roster, [1]);
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, filings: () => assert.fail('no filing read expected') };
    const references = createAssistantReferenceTable(1), missing = /couldn't find that workbook/u, unclear = /I started no check/u;
    for (const [target, expected] of [['the Payroll Roster', missing], ['Jane Doe', missing], ['the highlighted rows', unclear], ['the visible rows', unclear], ['row 5', unclear],
      ['the first 5 rows', unclear], ['rows 3 to 7', unclear], ['every sheet', unclear], ['these people except Jane Doe', unclear]] as const) {
      const request = AssistantM1RequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), expectedRevision: 1, worksheet,
        message: `Check ${target} for Emergency Contact documents filed by Relay` });
      const plan = planWorksheetCheck(captureNamedCheck(ports.workbooks, request), undefined);
      const reply = prepareWorksheetCheck(ports, plan, references, { worksheet, retain: () => assert.fail('no check expected') });
      assert.ok(reply && 'modelText' in reply);
      assert.match(reply.modelText, expected);
    }
    roster.unchanged();
  });
});

function checkChat(roster: ReturnType<typeof fixtureRoster>, fixture: ServedAssistantFixture, ports: Partial<WorksheetCheckPorts>, start?: ReturnType<typeof presenceSource>['start']) {
  const base: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, ...ports };
  const references = createAssistantReferenceTable(1), turn = { ...checkTurn(fixture), start };
  let memory: CheckMemory | undefined, replies = 0;
  return async (message: string, worksheet?: AssistantWorksheetScope) => {
    const plan = planWorksheetCheck({ message, worksheet }, memory, memory?.proposal?.replyId === `reply-${String(replies)}`);
    const check = prepareWorksheetCheck(base, plan, references, { worksheet, retain(next) { memory = next; } });
    replies++;
    if (check === undefined || 'modelText' in check) {
      if (check !== undefined && 'rendered' in check) check.rendered(`reply-${String(replies)}`);
      return check;
    }
    return check.execute({ workflow: 'worksheet-check', entries: [references.issue('S', roster.libraryId, NAME)] }, turn);
  };
}

it('asks which records to use, then checks only the captured rows and never sends their cells to the model', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two'], ['', 'Fixtureworker, Three']]]);
    const worksheet = captured(roster, [2, 3]), outbound: string[] = [];
    fixture.transport.setResponse(init => {
      if (typeof init.body !== 'string') throw new Error('synthetic request body required');
      outbound.push(init.body);
      const { model } = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), reference = /\[\[S[1-9]\d*\.g[1-9]\d*\]\]/u.exec(init.body)?.[0];
      assert.ok(reference);
      const output = [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'captured_check',
        arguments: JSON.stringify({ workflow: 'worksheet-check', entries: [reference] }), status: 'completed' }];
      return new Response(completedResponseStream(output, model, 'resp_captured'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const door = clientDoor(createDashboardClient({ baseUrl: fixture.origin }));
    const turn = await openChat(door), chat = async (input: Parameters<typeof turn>[0]) => JSON.stringify(await turn(input));
    const conditional = await chat({ message: 'Do these people, including Fixtureworker, have an Emergency Contact document?', worksheet });
    assert.match(conditional, /I started no check/u);
    const asked = await chat({ message: 'Do these people have an Emergency Contact document?', worksheet });
    assert.match(asked, /filed by Relay, or the ones currently on file in OnBase/u);
    assert.equal(outbound.length, 0);
    const proposal = await chat({ message: 'Filed by Relay' });
    assert.match(proposal, /Check 1 person \(2 selected rows\) in worksheet Roster 1 of workbook Fixture roster for Emergency Contact documents filed by Relay\? Reply yes to start\./u);
    assert.equal(outbound.length, 0);
    const answered = await chat({ message: 'yes' });
    assert.match(answered, /Checked 1 employees from 2 rows in worksheet 1/u);
    assert.match(answered, /Skipped rows without a valid Employee ID: worksheet 1 data row 3\./u);
    assert.match(answered, /Roster 1.*Fixture roster/u);
    assert.equal(outbound.length, 1);
    assert.match(await chat({ message: 'Emergency Contact documents filed by Relay', worksheet }), /Reply yes to start/u);
    assert.match(await chat({ message: 'Yes please', worksheet }), /Reply yes to start/u);
    assert.equal(outbound.length, 1);
    const repeated = await chat({ message: 'Yes', worksheet });
    assert.match(repeated, /Roster 1.*Fixture roster/u);
    assert.equal(outbound.length, 2);
    for (const body of outbound) {
      assert.doesNotMatch(body, /1099000|Fixtureworker|Fixture roster|Roster 1/u);
      for (const id of [worksheet.libraryId, worksheet.sheetId, ...worksheet.rowIds]) assert.equal(body.includes(id), false);
    }
    roster.unchanged();
  });
});

it('refuses a captured scope whose workbook version or rows are no longer current', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']]]), scope = captured(roster, [1]);
    const chat = checkChat(roster, fixture, { filings: () => assert.fail('no filing read expected') });
    const message = 'Which of these people have an Emergency Contact document filed by Relay?';
    for (const changed of [{ ...scope, version: scope.version + 1 }, { ...scope, libraryId: randomUUID() }, { ...scope, sheetId: randomUUID() }, { ...scope, rowIds: [randomUUID()] }]) {
      assert.match((await chat(message, changed))?.modelText ?? '', /changed after you pressed Send, so I checked nothing/u);
    }
    assert.match((await chat('Check these rows for Emergency Contact documents filed by Relay'))?.modelText ?? '', /select or filter the rows first/u);
  });
});

it('answers follow-ups and exports every source row from the retained result', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two'], [eid(0), 'Fixtureworker, One'], ['', 'Fixtureworker, Three']]]);
    let reads = 0;
    const chat = checkChat(roster, fixture, { filings: () => {
      reads++;
      return new Map([[eid(1), { state: 'found', run: lookupRun(eid(1), 'onbase') }]]);
    } });
    await chat('Which of these people have an Emergency Contact document filed by Relay?', captured(roster, [1, 2, 3, 4]));
    assert.equal(reads, 0);
    await chat('yes');
    const missing = await chat('Who is missing?');
    assert.ok(missing);
    assert.match(missing.modelText, /1 with no verified Relay upload in retained runs\.$/u);
    assert.match(JSON.stringify(missing.parts), /Roster 1.*Fixture roster/u);
    assert.doesNotMatch(missing.modelText, /Roster 1|Fixture roster/u);
    for (const question of ["Which rows don't have a valid employee ID?", 'Which employee IDs are not valid?']) {
      const skipped = await chat(question);
      assert.ok(skipped);
      assert.match(JSON.stringify(skipped.parts), /1 rows without a valid Employee ID.*worksheet 1 data row 4/u);
      assert.doesNotMatch(JSON.stringify(skipped.parts), /EID /u);
    }
    assert.match(JSON.stringify(missing.parts), new RegExp(`EID ${eid(0)}`, 'u'));
    assert.match((await chat('Which are unchecked?'))?.modelText ?? '', /0 unchecked\.$/u);
    const exported = await chat('Export the result');
    assert.ok(exported);
    assert.equal(exported.modelText, 'Saved the result with 4 source rows to Spreadsheets.');
    assert.match(JSON.stringify(exported.parts), /Roster 1.*Fixture roster/u);
    const saved = roster.library.catalog().find(entry => entry.name.startsWith('Emergency Contact check'));
    assert.ok(saved);
    const data = roster.library.read(saved.libraryId).workbook.sheets[0].rows.slice(1);
    for (const row of data) assert.deepEqual(row.cells.slice(-2).map(cell => cell.value), ['Roster 1', NAME]);
    const rows = data.map(row => row.cells.slice(0, 2).map(cell => cell.value));
    assert.deepEqual(rows, [[eid(0), 'worksheet 1 data row 1'], [eid(0), 'worksheet 1 data row 3'], [eid(1), 'worksheet 1 data row 2'], ['', 'worksheet 1 data row 4']]);
    assert.equal(reads, 1);
    assert.match((await chat('Are they currently on file?'))?.modelText ?? '', /cannot check OnBase/u);
    assert.equal(await chat('What can Relay do for new hires?'), undefined);
    roster.unchanged();
  });
});

it('starts no lookup for any reviewed phrasing and names the exact rows, sheet and source in the proposal', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two'], [eid(0), 'Fixtureworker, One']]]);
    const presence = presenceSource(LOOKUP), references = createAssistantReferenceTable(1);
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source,
      filings: () => assert.fail('no filing read expected') };
    const ending = { 'relay-filing': 'filed by Relay', 'onbase-presence': 'currently on file in OnBase' };
    const reply = (message: string, worksheet: AssistantWorksheetScope) => {
      const request = AssistantM1RequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), expectedRevision: 1, worksheet, message });
      const prepared = prepareWorksheetCheck(ports, planWorksheetCheck(captureNamedCheck(ports.workbooks, request), undefined), references, { worksheet, retain() {} });
      assert.ok(prepared === undefined || 'parts' in prepared, message);
      return prepared;
    };
    const proposes = (message: string, rows: string, source: keyof typeof ending | undefined) => {
      const prepared = reply(message, captured(roster, [1, 3]));
      assert.ok(prepared, message);
      const text = replyText(AssistantReplyPartsSchema.parse(prepared.parts));
      if (source === undefined) return assert.equal(text, SOURCE_QUESTION, message);
      assert.equal(text, `Check ${rows} in worksheet Roster 1 of workbook ${NAME} for Emergency Contact documents ${ending[source]}? Reply yes to start.`, message);
      assert.equal(prepared.modelText, 'Relay asked the operator to confirm a worksheet check. It has not started.');
    };
    for (const [message, source] of OPEN_SHEET_CHECKS) proposes(message, '1 person (2 selected rows)', source);
    for (const [message, worksheet, source] of NAMED_CHECKS) {
      if (worksheet === undefined) proposes(message.replace('Payroll Roster', NAME), '2 people (3 rows)', source);
    }
    for (const message of NOTICE_CHECKS) assert.match(reply(message, captured(roster, [1, 3]))?.modelText ?? '', /^I started no check/u, message);
    for (const message of ORDINARY_QUESTIONS) assert.equal(reply(message, captured(roster, [1, 3])), undefined, message);
    assert.equal(presence.start.mock.calls.length, 0);
    roster.unchanged();
  });
});

it('starts exactly the proposed lookups for a plain yes and nothing for a stale, changed or qualified one', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One'], [eid(1), 'Fixtureworker, Two'], [eid(2), 'Fixtureworker, Three']]]);
    const presence = presenceSource(LOOKUP), rows = captured(roster, [1, 3]), question = 'Which of these people have Emergency Contact documents on file?';
    const chat = checkChat(roster, fixture, { presence: presence.source }, presence.start);
    await chat(question, rows);
    assert.match((await chat('yes', captured(roster, [2])))?.modelText ?? '', /changed after I asked, so I checked nothing/u);
    assert.equal(await chat('yes', rows), undefined);
    await chat(question, rows);
    assert.equal(await chat('What can Relay do?', rows), undefined);
    assert.equal(await chat('yes', rows), undefined);
    await chat(question, rows);
    assert.match((await chat('Yes, but only Fixtureworker', rows))?.modelText ?? '', /It has not started/u);
    assert.equal(presence.start.mock.calls.length, 0);
    const checked = chat('yes', rows);
    await vi.waitFor(() => assert.equal(presence.listeners.size, 2));
    for (const id of presence.waves[0]) {
      presence.results.set(id, 'found');
      presence.settle(id, 'done');
    }
    assert.match((await checked)?.modelText ?? '', /^Checked 2 employees from 2 rows/u);
    assert.deepEqual(presence.start.mock.calls.map(([, request]) => request.entries), [[eid(0), eid(2)]]);
    assert.equal(await chat('yes', rows), undefined);
    assert.equal(presence.start.mock.calls.length, 1);
    roster.unchanged();
  });
});

it('refuses a yes after the workbook changed', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']]]);
    let library = roster.library;
    const chat = checkChat(roster, fixture, { workbooks: () => library, filings: () => assert.fail('no filing read expected') });
    await chat('Check these rows for Emergency Contact documents filed by Relay', captured(roster, [1]));
    library = { ...library, catalog: () => [] };
    assert.match((await chat('yes'))?.modelText ?? '', /so I checked nothing/u);
  });
});
