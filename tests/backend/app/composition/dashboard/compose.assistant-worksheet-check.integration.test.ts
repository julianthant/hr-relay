import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { z } from "zod";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { prepareWorksheetCheck, type WorksheetCheckPorts } from "../../../../../src/backend/assistant/worksheet-check.js";
import { createWorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { AssistantAcceptedTurnSchema, AssistantReplyPartsSchema } from "../../../../../src/models/dashboard/assistant.js";
import { RunRecordSchema, type RunRecord } from "../../../../../src/models/run/record.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { unexpectedWorkbookSync } from "../../../../support/helpers/backend/workbook-sync.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const NAME = 'Fixture roster', LOOKUP = 'onbase-lookup';
const eid = (index: number) => String(10_990_000 + index);
const filed = `Check the ${NAME} for Emergency Contact documents filed by Relay`;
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
  const entry = library.catalog().find(candidate => candidate.libraryId === workbook.libraryId); assert.ok(entry);
  library.localLibraryAction(entry.libraryId, { operationId: randomUUID(), expectedRevision: entry.state.revision, expectedVersion: entry.version,
    change: { kind: 'metadata', metadata: { typeId: type.id, sharePoint: null } } }, clock.now().toISOString());
  const expected = library.read(entry.libraryId), journal = library.journal(entry.libraryId);
  return { library, libraryId: entry.libraryId, unchanged() {
    assert.deepEqual(library.read(entry.libraryId), expected);
    assert.deepEqual(library.journal(entry.libraryId), journal);
  } };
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
    const run = records.get(id); assert.ok(run);
    records.set(id, { ...run, version: PositiveIntSchema.parse(run.version + 1), lifecycle: { state: 'terminal', outcome, endedAt: run.updatedAt } });
    listeners.get(id)?.();
  };
  const source: NonNullable<WorksheetCheckPorts['presence']> = { workflowId: LOOKUP, entry: value => value,
    admittedEid(run) { const input = LookupInput.safeParse(run.input.parsed.value); return input.success ? input.data.emplId : undefined; },
    runs: { read: id => records.get(id), result(id) { const state = results.get(id); return state === undefined ? null : { state }; },
      observe(id, listener) { listeners.set(id, listener); return () => { listeners.delete(id); }; },
      async cancel(run) { cancelled.push(run.envelope.runId); settle(run.envelope.runId, 'cancelled'); return true; } } };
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
      assert.doesNotMatch(outbound, /1099000|Fixtureworker/u);
      assert.equal(outbound.includes('"name":"start_session"'), true);
      assert.equal(outbound.includes('"name":"read_spreadsheets"'), false);
      const reference = /\[\[S[1-9]\d*\.g[1-9]\d*\]\]/u.exec(outbound)?.[0]; assert.ok(reference);
      calls++;
      const output = [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'worksheet_check',
        arguments: JSON.stringify({ workflow: 'worksheet-check', entries: [reference] }), status: 'completed' }];
      return new Response(completedResponseStream(output, request.model, 'resp_worksheet'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const sessions = context.database.authority.runSessions.list();
    assert.deepEqual(await send(clientDoor(createDashboardClient({ baseUrl: origin })), { message: filed }), { state: 'answered', text: [
      "Checked 2 employees from 3 rows in worksheet 1 against Relay's retained Emergency Contact filing run history (all available dates).", '0 filed by Relay.', '2 with no verified Relay upload in retained runs.',
      `EID ${eid(0)} · worksheet 1 data row 1, worksheet 1 data row 3`, `EID ${eid(1)} · worksheet 1 data row 2`,
      'Earlier or deleted runs may be unavailable. A missing verified Relay upload does not show that OnBase lacks the document.',
    ].join('\n') });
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
    const documents = `Check the ${NAME} for Emergency Contact documents`;
    for (const [message, text] of [
      [documents, 'Do you want OnBase checked for each employee\'s Emergency Contact document, or Relay\'s own filing records? Ask again ending with "in OnBase" or "filed by Relay".'],
      [`${documents} in OnBase`, 'Relay cannot check OnBase for Emergency Contact documents here. To check Relay\'s own filing records, ask again ending with "filed by Relay".'],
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
    const check = prepareWorksheetCheck(ports, message, references), turn = checkTurn(fixture);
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
    const unmapped = prepareWorksheetCheck(ports, message.replace('Full Name', 'Status'), references);
    assert.ok(unmapped && 'execute' in unmapped);
    assert.match((await unmapped.execute({ workflow: 'worksheet-check', entries: [token] }, turn)).modelText, /one mapped column with that header/u);
    roster.unchanged();
  });
});

it('reads document presence in waves of 20 and keeps failed and unchecked employees apart after Stop', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [Array.from({ length: 22 }, (_, index) => [eid(index), 'Fixtureworker, Sample'])]);
    const presence = presenceSource(LOOKUP), controller = new AbortController(), stop = Symbol('operator-stop'), progress: unknown[] = [];
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source };
    const references = createAssistantReferenceTable(1);
    const check = prepareWorksheetCheck(ports, `Check the ${NAME} for Emergency Contact documents in OnBase`, references);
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

it('refuses a presence run that was not admitted as the read-only lookup workflow', async () => {
  await withServedAssistant(async fixture => {
    const roster = fixtureRoster(fixture, [[[eid(0), 'Fixtureworker, One']]]), presence = presenceSource('onbase');
    const ports: WorksheetCheckPorts = { clock: fixture.clock, workbooks: () => roster.library, runs: unusedRuns, presence: presence.source };
    const references = createAssistantReferenceTable(1);
    const check = prepareWorksheetCheck(ports, `Check the ${NAME} for Emergency Contact documents in OnBase`, references);
    assert.ok(check && 'execute' in check);
    await assert.rejects(check.execute({ workflow: 'worksheet-check', entries: [references.issue('S', roster.libraryId, NAME)] },
      { ...checkTurn(fixture), start: presence.start }), /ASSISTANT_READ_UNAVAILABLE/u);
    assert.equal(presence.listeners.size, 0);
    roster.unchanged();
  });
});
