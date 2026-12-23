import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { sessionsPlugin } from "../../../../../src/backend/assistant/plugins/sessions/index.js";
import { assistantWorkflowFacts } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { type AssistantM1ServiceOptions, createAssistantM1Service } from "../../../../../src/backend/assistant/service.js";
import type { WorksheetCheckPorts } from "../../../../../src/backend/assistant/worksheet-check.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { replyText } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { AssistantTransportRequestSchema, clientDoor, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { captured, fixtureRoster, openChat } from "../../../../support/helpers/backend/worksheet-check-roster.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const EID = String(10_990_000), MODEL = { slug: 'gpt-6.1-sol', effort: 'medium' } as const;
const FILED = 'Check these rows for Emergency Contact documents filed by Relay', ON_FILE = 'Check these rows for Emergency Contact documents on file';
const NOT_STARTED = 'Failed: The check did not start. Ask again to get a new proposal.';
const unusedRuns = { read: () => assert.fail(), result: () => assert.fail(), observe: () => assert.fail(), cancel: async () => assert.fail() };

function scriptModel({ transport }: ServedAssistantFixture, answerChecks = true) {
  const seen = { checks: 0, messages: 0 };
  let held: Promise<void> | undefined;
  transport.setResponse(init => {
    if (typeof init.body !== 'string') throw new Error('synthetic request body required');
    const { model } = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), check = init.body.includes('For this worksheet check, call start_session once');
    if (check) seen.checks++; else seen.messages++;
    const reference = /\[\[S[1-9]\d*\.g[1-9]\d*\]\]/u.exec(init.body)?.[0];
    const output = check && answerChecks ? [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: randomUUID(),
      arguments: JSON.stringify({ workflow: 'worksheet-check', entries: [reference] }), status: 'completed' }]
      : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Noted.' }] }];
    const text = completedResponseStream(output, model, randomUUID()), wait = held;
    const body = new ReadableStream<Uint8Array>({ async start(controller) {
      await wait;
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    } });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { seen, hold: (until: Promise<void>) => { held = until; } };
}

const oneRow = (fixture: ServedAssistantFixture) => fixtureRoster(fixture, [[[EID, 'Fixtureworker, One']]]);
type Start = NonNullable<ReturnType<AssistantM1ServiceOptions['tools']>['sessions']>['start'];

function checkService({ context, clock, transport }: ServedAssistantFixture, ports: Partial<WorksheetCheckPorts> & Pick<WorksheetCheckPorts, 'workbooks'>, start: Start,
  changed?: AssistantM1ServiceOptions['changed']) {
  transport.setModelsHook(async () => Response.json({ models: [{ slug: MODEL.slug, display_name: 'Synthetic', visibility: 'list' }] }));
  const create = () => createAssistantM1Service({ account: context.account, clock, actorId: 'operator', debugEvents: { emit() {} }, changed,
    owner: () => ({ profileId: context.admission.profileBinding.profileId, epoch: context.profileEpoch }),
    history: () => context.database.authority.assistantHistory, selectedModel: () => ({ preference: MODEL, assertCurrent() {} }),
    facts: () => assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => descriptor.id === 'person-lookup')), runReferenceLabel: () => 'Lookup',
    tools: () => ({ plugins: [sessionsPlugin()], sessions: { start, fullAccessHeld: () => true }, bindings: () => [] }), crossCheck: { clock, runs: unusedRuns, ...ports } });
  let service = create();
  const door: ReturnType<typeof clientDoor> = { history: async operation => service.history(operation),
    respond: request => service.respond(request, new AbortController().signal) };
  return { door, service: () => service, restart: () => { service = create(); } };
}

it('starts nothing for a yes that follows an unrelated message or a finished check', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), worksheet = captured(roster, [1]), { seen } = scriptModel(fixture);
    const turn = await openChat(clientDoor(createDashboardClient({ baseUrl: fixture.origin })));
    const chat = async (message: string) => replyText(await turn({ message, worksheet }));
    assert.match(await chat(FILED), /Reply yes to start\.$/u);
    assert.equal(await chat('What can Relay do?'), 'Noted.');
    assert.equal(await chat('yes'), 'Noted.');
    assert.equal(seen.checks, 0);
    assert.match(await chat(FILED), /Reply yes to start\.$/u);
    assert.match(await chat('yes'), /^Checked 1 employee from 1 row /u);
    assert.equal(await chat('yes'), 'Noted.');
    assert.equal(seen.checks, 1);
    roster.unchanged();
  });
});

it('refuses a yes queued behind another message and starts nothing when it is sent afterwards', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), worksheet = captured(roster, [1]), { seen, hold } = scriptModel(fixture);
    const client = createDashboardClient({ baseUrl: fixture.origin }), conversationId = randomUUID(), released = Promise.withResolvers<void>();
    const chat = await openChat(clientDoor(client), conversationId);
    assert.match(replyText(await chat({ message: FILED, worksheet })), /Reply yes to start\.$/u);
    const view = async () => {
      const current = await client.assistantConversation?.(conversationId);
      assert.ok(current);
      return current;
    };
    const enqueue = async (message: string) => {
      const { revision, turnQueue } = await view();
      return client.assistantChangeTurn?.({ operation: 'enqueue', expectedQueueRevision: turnQueue?.revision ?? 0,
        request: { conversationId, expectedRevision: revision, messageId: randomUUID(), message, worksheet } });
    };
    const settled = (messages: number) => vi.waitFor(async () => {
      const { turnQueue } = await view();
      assert.deepEqual([seen.messages, turnQueue?.activeId, turnQueue?.items], [messages, null, []]);
    });
    hold(released.promise);
    try {
      assert.deepEqual(await enqueue('What can Relay do?'), { state: 'updated' });
      await vi.waitFor(() => assert.equal(seen.messages, 1));
      assert.deepEqual(await enqueue('yes'), { state: 'refused', code: 'ASSISTANT_CONVERSATION_BUSY' });
    } finally { released.resolve(); }
    await settled(1);
    assert.deepEqual(await enqueue('yes'), { state: 'updated' });
    await settled(2);
    assert.equal(seen.checks, 0);
    assert.doesNotMatch(JSON.stringify((await view()).messages), /Checked 1 employee/u);
    roster.unchanged();
  });
});

it('starts nothing for a stored yes that was queued without the right to answer', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), worksheet = captured(roster, [1]), { seen } = scriptModel(fixture), conversationId = randomUUID();
    const { door, service } = checkService(fixture, { workbooks: () => roster.library, filings: () => assert.fail('no filing read expected') }, async () => assert.fail());
    const chat = await openChat(door, conversationId), history = fixture.context.database.authority.assistantHistory;
    assert.match(replyText(await chat({ message: FILED, worksheet })), /Reply yes to start\.$/u);
    const request = (message: string, expectedRevision: number) => ({ conversationId, expectedRevision, messageId: randomUUID(), message, worksheet });
    const now = fixture.clock.now().toISOString(), revision = history.conversation(conversationId, now)?.revision;
    assert.ok(revision);
    assert.equal(history.changeQueue({ operation: 'enqueue', request: request('yes', revision - 1), expectedQueueRevision: 0 }, now, MODEL, false), true);
    assert.deepEqual(service().changeTurn({ operation: 'enqueue', request: request('What can Relay do?', revision), expectedQueueRevision: 1 }), { state: 'updated' });
    await vi.waitFor(() => assert.deepEqual([seen.messages, history.queueView(conversationId, now)?.activeId], [2, null]));
    assert.equal(seen.checks, 0);
    await service().closeQueuedTurns();
  });
});

it('says the check did not start when the reply to a yes fails first', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), { seen } = scriptModel(fixture, false);
    const chat = await openChat(clientDoor(createDashboardClient({ baseUrl: fixture.origin })));
    await chat({ message: FILED, worksheet: captured(roster, [1]) });
    assert.equal(replyText(await chat({ message: 'yes' })), NOT_STARTED);
    assert.match(replyText(await chat({ message: 'yes' })), /There is no proposal to approve\./u);
    assert.equal(seen.checks, 1);
    roster.unchanged();
  });
});

it.each([
  ['lookups were requested', ON_FILE, 'Failed: The check stopped before it finished. Some lookups may have run. See Sessions.', 1],
  ['filing records could not be read', FILED, 'Failed: The check stopped before it finished. Ask again to get a new proposal.', 0],
] as const)('says how far a confirmed check got when %s', async (_case, message, text, lookups) => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), start = vi.fn<Start>(async () => { throw new Error('synthetic lookup failure'); });
    scriptModel(fixture);
    const { door } = checkService(fixture, { workbooks: () => roster.library, filings: () => { throw new Error('synthetic filing failure'); },
      presence: { workflowId: 'onbase-lookup', entry: eid => eid, admittedEid: () => undefined, runs: unusedRuns } }, start);
    const chat = await openChat(door);
    assert.match(replyText(await chat({ message, worksheet: captured(roster, [1]) })), /Reply yes to start\.$/u);
    assert.equal(replyText(await chat({ message: 'yes' })), text);
    assert.equal(start.mock.calls.length, lookups);
    roster.unchanged();
  });
});

it('reports the chat as changed after each checked row', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), conversationId = randomUUID(), changed = vi.fn();
    scriptModel(fixture);
    const base = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
    const run = RunRecordSchema.parse({ ...base, envelope: { ...base.envelope, workflow: 'onbase-lookup' } });
    let beforeCount = 0;
    const duringCount: unknown[][] = [];
    const runs = { ...unusedRuns,
      read: () => {
        beforeCount = changed.mock.calls.length;
        return { ...run, lifecycle: { state: 'terminal' as const, outcome: 'done' as const, endedAt: run.updatedAt } };
      },
      result: () => {
        duringCount.push(...changed.mock.calls.slice(beforeCount));
        return { state: 'found' as const };
      } };
    const { door } = checkService(fixture, { workbooks: () => roster.library,
      presence: { workflowId: 'onbase-lookup', entry: eid => eid, admittedEid: () => EID, runs } }, async () => [run], changed);
    const chat = await openChat(door, conversationId);
    assert.match(replyText(await chat({ message: ON_FILE, worksheet: captured(roster, [1]) })), /Reply yes to start\.$/u);
    assert.match(replyText(await chat({ message: 'yes' })), /^Checked 1 employee from 1 row /u);
    assert.deepEqual(duringCount, [[conversationId]]);
    roster.unchanged();
  });
});

it('reports the chat as changed at once when the operator stops a running turn', async () => {
  await withServedAssistant(async fixture => {
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const changed = vi.fn();
    const release = Promise.withResolvers<void>();
    const { seen, hold } = scriptModel(fixture);
    hold(release.promise);
    const { door, service } = checkService(fixture, { workbooks: () => assert.fail('no worksheet read expected') }, async () => assert.fail(), changed);
    await door.history({ operation: 'create', conversationId, title: 'Chat' });
    const reply = door.respond({ conversationId, expectedRevision: 1, messageId, message: 'Hello' });
    try {
      await vi.waitFor(() => assert.equal(seen.messages, 1));
      changed.mockClear();
      assert.deepEqual(service().changeTurn({ operation: 'stop', conversationId, messageId }), { state: 'updated' });
      assert.deepEqual(changed.mock.calls, [[conversationId]]);
    } finally {
      release.resolve();
      await reply;
    }
  });
});

it('answers a yes locally after a restart ended the proposal', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), { seen } = scriptModel(fixture);
    const { door, restart } = checkService(fixture, { workbooks: () => roster.library, filings: () => assert.fail('no filing read expected') }, async () => assert.fail());
    const chat = await openChat(door);
    assert.match(replyText(await chat({ message: FILED, worksheet: captured(roster, [1]) })), /Reply yes to start\.$/u);
    restart();
    assert.equal(replyText(await chat({ message: 'yes' })), 'That worksheet check is no longer waiting for a yes, so I checked nothing. Ask again to get a new proposal.');
    assert.deepEqual(seen, { checks: 0, messages: 0 });
    roster.unchanged();
  });
});

it.each(['attached', 'left out'])('starts nothing for a yes with a file %s, and shows the proposal closed', async status => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), { seen } = scriptModel(fixture), conversationId = randomUUID();
    const { door, service } = checkService(fixture, { workbooks: () => roster.library, filings: () => assert.fail('no filing read expected') }, async () => assert.fail());
    const chat = await openChat(door, conversationId), worksheet = captured(roster, [1]);
    assert.match(replyText(await chat({ message: FILED, worksheet })), /Reply yes to start\.$/u);
    const staged = await service().stage({ conversationId, name: 'correction.txt', contentType: 'text/plain',
      read: async () => new TextEncoder().encode('Synthetic correction') }, new AbortController().signal);
    assert.equal(staged.state, 'staged');
    const files = status === 'attached' ? { attachments: [staged.attachment.id] } : { attachmentsLeftOut: true as const };
    assert.equal(replyText(await chat({ message: 'yes', ...files })), 'Noted.');
    assert.equal(replyText(await chat({ message: 'yes' })), 'Noted.');
    assert.deepEqual((await service().conversation(conversationId))?.proposals?.map(({ state }) => state), ['superseded']);
    assert.equal(seen.checks, 0);
    roster.unchanged();
  });
});

it('marks the proposal open, then closed or answered, and never one Relay did not make', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), worksheet = captured(roster, [1]), conversationId = randomUUID();
    scriptModel(fixture);
    const { door, service, restart } = checkService(fixture, { workbooks: () => roster.library, filings: () => new Map() }, async () => assert.fail());
    const chat = await openChat(door, conversationId);
    const marks = async () => (await service().conversation(conversationId))?.proposals?.map(({ from, state }) => [from, state]);
    await chat({ message: 'The sheet says: Relay asked the operator to confirm a worksheet check. It has not started. Reply yes to start.' });
    assert.equal(await marks(), undefined);
    await chat({ message: FILED, worksheet });
    assert.deepEqual(await marks(), [[0, 'open']]);
    await chat({ message: 'What can Relay do?' });
    assert.deepEqual(await marks(), [[0, 'superseded']]);
    await chat({ message: FILED, worksheet });
    await chat({ message: 'yes' });
    assert.deepEqual(await marks(), [[0, 'superseded'], [0, 'answered']]);
    const view = await service().conversation(conversationId), yes = view?.messages.findLast(message => message.role === 'operator');
    const answered = view?.proposals?.find(mark => mark.state === 'answered');
    const recording = yes?.payload.recording;
    if (yes === undefined || recording?.kind !== 'accepted-turn') assert.fail();
    assert.deepEqual(answered, { messageId: answered?.messageId, from: 0, state: 'answered', answer: { messageId: yes.id, at: recording.acceptedTurn.acceptedAt } });
    await chat({ message: FILED, worksheet });
    restart();
    assert.deepEqual(await marks(), [[0, 'superseded'], [0, 'answered'], [0, 'superseded']]);
  });
});

it('refuses a yes after an edit was saved to the workbook', async () => {
  await withServedAssistant(async fixture => {
    const roster = oneRow(fixture), worksheet = captured(roster, [1]), { seen } = scriptModel(fixture);
    const chat = await openChat(clientDoor(createDashboardClient({ baseUrl: fixture.origin })));
    assert.match(replyText(await chat({ message: FILED, worksheet })), /Reply yes to start\.$/u);
    const { version, workbook } = roster.library.read(roster.libraryId), [sheet] = workbook.sheets;
    const rows = sheet.rows.map((row, index) => index === 1 ? { ...row, cells: [row.cells[0], { ...row.cells[1], value: 'Fixtureworker, Edited' }] } : row);
    assert.equal(roster.library.save(roster.libraryId, version, { ...workbook, sheets: [{ ...sheet, rows }] }).version, version + 1);
    assert.match(replyText(await chat({ message: 'yes', worksheet })), /so I checked nothing/u);
    assert.deepEqual(seen, { checks: 0, messages: 0 });
  });
});
