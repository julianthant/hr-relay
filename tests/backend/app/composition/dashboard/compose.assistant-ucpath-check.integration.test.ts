import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { z } from "zod";
import { workflowModuleOf } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { prepareSeparationsCrossCheck, type CrossCheckPorts } from "../../../../../src/backend/assistant/separations-cross-check.js";
import { AssistantAcceptedTurnSchema } from "../../../../../src/models/dashboard/assistant.js";
import { readCrossCheckResult } from "../../../../../src/backend/assistant/ucpath-check-evidence.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { buildRunResult } from "../../../../../src/backend/runs/lifecycle/run-result.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { createWorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { SearchPersonOrgOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { UcpathReadContactsWithOtherPhones } from "../../../../../src/models/systems/ucpath/read-contacts-with-other-phones.js";
import { SearchPersonOrg } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { UcpathCheckResult } from "../../../../../src/models/workflows/ucpath-check/input.js";
import { deriveTraceId } from "../../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { descriptorRuntimeNodes, workflowTerminalResultExecution } from "../../../../../src/workflow-kit/workflow.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { unexpectedWorkbookSync } from "../../../../support/helpers/backend/workbook-sync.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const job = { state: 'found', jobStatus: 'terminated', terminationDate: '09/01/2026' } as const;
const transaction = { state: 'withdrawn', status: 'Withdrawn', savedDate: '06/10/26 9:12:34.123456AM' } as const;
const notSavedTransaction = { ...transaction, state: 'not-saved', status: 'Pushed Back' } as const;
const contact = { name: 'Example Contact', relationship: 'Parent', primary: true, phone: '2025550100',
  otherPhones: [{ type: 'Work', number: '202-555-0110', extension: '12' }],
  address: { kind: 'explicit', fields: { address1: '1 Example Street', address2: null, city: 'Example', state: 'CA', postalCode: '90000', country: null } } };
const [personExample] = SearchPersonOrg.example.results; assert.ok(personExample);
const person = { ...personExample, emplId: EXECUTOR_EID, name: 'Example, Alex' };
const personSearch = { results: [person], selection: { status: 'resolved', selected: person, candidateEids: [person.emplId] } };
const persistedContacts = { ...UcpathReadContactsWithOtherPhones.example.contacts, emplId: person.emplId,
  displayedName: person.name, rows: [{ kind: 'contact', rowIndex: 0, effect: contact }] };

const fixtureEidBase = 10_990_000;

function fixtureTracker({ context, transport, clock }: ServedAssistantFixture, count: number | 'conflict') {
    const repository = context.database.authority.workbooks;
    const library = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository, clock });
    const fields = ['eid', 'fullName', 'separationDate'], headers = ['Employee ID', 'Full Name', 'Separation Date'];
    const type = library.putType({ id: 'separations-tracker', name: 'Separations tracker', keyFieldId: 'eid', fields, defaultWorkbookId: null });
    const row = (values: string[]) => ({ id: randomUUID(), cells: values.map(value => ({ value })) });
    const data = count === 'conflict' ? [
      row([String(fixtureEidBase), 'Fixtureworker, First', '2026-09-01']),
      row([String(fixtureEidBase), 'Fixtureworker, Second', '2026-09-02']),
    ] : Array.from({ length: count }, (_, index) => row([String(fixtureEidBase + index), 'Fixtureworker, Sample', '2026-09-01']));
    const workbook = library.create({ name: type.name, themes: [], hasFormulas: false, sheets: [{ id: randomUUID(), name: 'Tracker', width: 3,
      hidden: [], columnBindings: fields.map((fieldId, index) => ({ id: randomUUID(), sourceColumn: index, sourceHeader: headers[index], fieldId, basis: 'header' })),
      rows: [row(headers), ...data],
    }] });
    const entry = library.catalog().find(candidate => candidate.libraryId === workbook.libraryId); assert.ok(entry);
    library.localLibraryAction(entry.libraryId, { operationId: randomUUID(), expectedRevision: entry.state.revision, expectedVersion: entry.version,
      change: { kind: 'metadata', metadata: { typeId: type.id, sharePoint: null } } }, clock.now().toISOString());
    const expected = library.read(entry.libraryId), journal = library.journal(entry.libraryId);
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw new Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      const outbound = JSON.stringify(request);
      assert.equal(outbound.includes(String(fixtureEidBase)), false);
      assert.doesNotMatch(outbound, /Fixtureworker|2026-09-01/u);
      const reference = /\[\[S[1-9]\d*\.g[1-9]\d*\]\]/u.exec(outbound)?.[0]; assert.ok(reference);
      const output = [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'tracker_check',
        arguments: JSON.stringify({ workflow: 'separations-cross-check', entries: [reference] }), status: 'completed' }];
      return new Response(completedResponseStream(output, request.model, 'resp_tracker'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    return () => {
      assert.deepEqual(library.read(entry.libraryId), expected);
      assert.deepEqual(library.journal(entry.libraryId), journal);
    };
}

const trackerMessage = 'Check the Separations tracker against UCPath';

it('checks only the operator-selected workbook and conflicting tracker row', async () => {
  await withServedAssistant(async fixture => {
    const sameWorkbook = fixtureTracker(fixture, 'conflict'), { clock, context } = fixture;
    const library = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: context.database.authority.workbooks, clock });
    const selected = library.catalog().find(entry => entry.name === 'Separations tracker');
    assert.ok(selected);
    const other = { ...selected, libraryId: randomUUID(), name: 'Other tracker' };
    const eid = String(fixtureEidBase), base = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
    const run = RunRecordSchema.parse({ ...base, envelope: { ...base.envelope, workflow: 'ucpath-check' },
      input: { ...base.input, parsed: { ...base.input.parsed, value: { emplId: eid, checkKind: 'job-row' } } } });
    const ports: CrossCheckPorts = { clock, workbooks: () => ({ catalog: () => [other, selected],
      read: id => library.read(id), createReferenceCapture: () => library.createReferenceCapture() }),
      runs: { read: () => ({ ...run, lifecycle: { state: 'terminal', outcome: 'done', endedAt: run.updatedAt } }),
        result: () => ({ state: 'found', fields: { eid, name: 'Fixtureworker, Second', date: '09/02/2026' } }),
        observe: () => assert.fail(), cancel: async () => assert.fail() } };
    const accepted = AssistantAcceptedTurnSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), ordinal: 1,
      acceptedRevision: 2, acceptedAt: clock.now().toISOString(), profileId: randomUUID(), epoch: 1, proposalAnswer: null });
    const start = vi.fn(async () => [run]);
    const turn = { accepted, start, signal: new AbortController().signal, stopped: () => false, assertOwner() {}, assertCurrent() {}, progress() {} };
    const prepare = (message: string) => {
      const references = createAssistantReferenceTable(1);
      const alternate = references.issue('S', other.libraryId, other.name);
      const check = prepareSeparationsCrossCheck(ports, message, references);
      assert.ok(check && 'execute' in check);
      const token = references.issue('S', selected.libraryId, selected.name);
      const execute = (entry: string) => check.execute({ workflow: 'separations-cross-check', entries: [entry] }, turn);
      return { execute, alternate, token };
    };
    const unresolved = prepare(trackerMessage);
    assert.match((await unresolved.execute(unresolved.token)).modelText, /conflicting EID/u);
    const chosen = prepare(trackerMessage + ' using worksheet 1 data row 2');
    await assert.rejects(chosen.execute(chosen.alternate), /ASSISTANT_PROPOSAL_REFUSED/u);
    assert.equal(start.mock.calls.length, 0);
    assert.equal((await chosen.execute(chosen.token)).modelText, 'Checked 1 rows against UCPath. 1 match. 0 differ. 0 not found.');
    assert.equal(start.mock.calls.length, 1);
    sameWorkbook();
  });
});

it('refuses the 201st tracker row before creating any UCPath run or changing the workbook', async () => {
  await withServedAssistant(async fixture => {
    const { context, origin } = fixture, sameWorkbook = fixtureTracker(fixture, 201);
    const sessions = context.database.authority.runSessions.list();
    const result = await send(clientDoor(createDashboardClient({ baseUrl: origin })), { message: trackerMessage });
    assert.deepEqual(result, { state: 'answered', text: 'This tracker has 201 rows and a cross-check can check up to 200.' });
    assert.deepEqual(context.database.authority.runSessions.list(), sessions);
    sameWorkbook();
  });
});

it('serves one cross-check chip and stops admitted UCPath rows without starting the next wave', async () => {
  await withServedAssistant(async fixture => {
    const { context, origin, post } = fixture, sameWorkbook = fixtureTracker(fixture, 21);
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID(), messageId = randomUUID();
    const conversation = client.assistantConversation?.bind(client);
    assert.ok(conversation);
    assert.deepEqual(await post('assistant/history', { operation: 'create', conversationId, title: 'Tracker check' }),
      { state: 'saved', conversationId, revision: 1 });
    const started = client.assistantRespond({ conversationId, messageId, expectedRevision: 1, message: trackerMessage });
    const { authority } = context.database;
    try {
      await vi.waitFor(async () => {
        const view = await conversation(conversationId);
        assert.deepEqual(view.crossCheck, { messageId, label: 'Cross-check · Separations tracker', total: 21, completed: 0, stopping: false });
        assert.deepEqual(view.sessions, []);
        assert.equal(authority.runSessions.list().flatMap(session => authority.runs.listBySession(session.sessionId)).length, 20);
      }, { timeout: 12_000, interval: 50 });
    } finally {
      const stopped = await post('assistant/turns', { operation: 'stop', conversationId, messageId });
      assert.deepEqual(stopped, { state: 'updated' });
    }
    const answer = await started;
    assert.ok(answer.kind === 'result' && answer.result.state === 'answered');
    assert.deepEqual(answer.result.reply.parts[0], { kind: 'text', runs: [{ kind: 'plain', text: 'Stopped. Checked 0 of 21 rows against UCPath.' }] });
    const runs = authority.runSessions.list().flatMap(session => authority.runs.listBySession(session.sessionId));
    assert.equal(runs.length, 20);
    assert.ok(runs.every(run => run.envelope.workflow === 'ucpath-check' && !run.envelope.dryRun && run.lifecycle.state === 'terminal' && run.lifecycle.outcome === 'cancelled'));
    assert.equal((await conversation(conversationId)).crossCheck, undefined);
    sameWorkbook();
  }, { spawn: request => new ScriptedWorkerChild(7001, request, { ready: true, exitOnStop: true, reply: () => ({ state: 'done', result: null }) }) });
});

it.each([
  ['job row', { input: { emplId: EXECUTOR_EID, checkKind: 'job-row' }, nodeId: 'job-row', outputs: { 'job-row': job }, expected: job }],
  ['transaction', { input: { emplId: EXECUTOR_EID, checkKind: 'transaction', transactionNumber: 'T009000001' },
    nodeId: 'read-transaction', outputs: { 'read-transaction': transaction }, expected: transaction }],
  ['not-saved transaction', { input: { emplId: EXECUTOR_EID, checkKind: 'transaction', transactionNumber: 'T009000001' },
    nodeId: 'read-transaction', outputs: { 'read-transaction': notSavedTransaction }, expected: notSavedTransaction }],
  ['emergency contacts', { input: { emplId: EXECUTOR_EID, checkKind: 'emergency-contacts' },
    nodeId: 'read-emergency-contacts', outputs: { 'find-contact-employee': personSearch, 'read-emergency-contacts': { contacts: persistedContacts } },
    expected: { state: 'contacts-on-file', contacts: [{ name: contact.name, relationship: contact.relationship,
      phone: { type: 'Primary', number: contact.phone }, otherPhones: contact.otherPhones, address: contact.address }] } }],
] as const)('reads a settled UCPath %s through the served assistant', async (kind, { input, nodeId, outputs, expected }) => {
  await withServedAssistant(async ({ context, transport, clock, origin }) => {
    const { database } = context;
    const { descriptor } = workflowModuleOf('ucpath-check');
    const now = clock.now().toISOString();
    const config = database.authority.runtimeConfig.get(); assert.ok(config);
    const candidate = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
    const runId = candidate.envelope.runId;
    const queued = RunRecordSchema.parse({
      ...candidate, createdAt: now, updatedAt: now,
      envelope: { ...candidate.envelope, workflow: descriptor.id, traceId: deriveTraceId(descriptor.code, runId, clock),
        descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
        resolvedInstance: { ucpath: 'prod' }, enqueuedAt: now,
        configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint },
      input: { raw: input, ingressSchemaHash: deriveSchemaHash(descriptor.input, 'input'),
        parsed: { schemaHash: deriveSchemaHash(descriptor.canonicalInput, 'output'), value: input, protectedBindings: [] } },
    });
    const settled = database.withAuthorityTransaction(repositories => {
      const { workerId } = admitFixtureSlot(repositories, descriptor.id, 1, now);
      assert.equal(repositories.runs.enqueue(queued).state, 'inserted');
      createTimelineEmitter({ repository: repositories.timelineEvents, clock }).emit(runQueuedSpanEvent({
        run: queued, actorId: LOCAL_OPERATOR_ACTOR_ID, title: 'Check in UCPath',
      }));
      const claimed = repositories.runs.claimNext({ workflow: descriptor.id, workerId, now });
      assert.ok(claimed.state === 'claimed' && claimed.run.envelope.runId === runId);
      const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
      const claimFields = { workerId, claimedAt: now, heartbeatAt: now };
      const validating = repositories.runs.transition({ runId, claim, expectedVersion: claimed.run.version, now,
        lifecycle: { state: 'validating', ...claimFields } });
      assert.equal(validating.state, 'applied');
      const running = repositories.runs.transition({ runId, claim, expectedVersion: validating.run.version, now,
        lifecycle: { state: 'running', currentNodeId: nodeId, ...claimFields } });
      assert.equal(running.state, 'applied');
      const nodes = descriptorRuntimeNodes(descriptor);
      const evidence = workflowTerminalResultExecution(descriptor).dependsOn.map(dependency => {
        const value: unknown = Reflect.get(outputs, dependency);
        if (value === undefined) return { state: 'not-run', nodeId: dependency, reason: 'condition-false' };
        const node = nodes.find(candidate => candidate.id === dependency);
        assert.ok(node?.kind === 'task' && value !== null && typeof value === 'object');
        const checkpoint = RunCheckpointRecordSchema.parse({
          workflowId: descriptor.id, runId, nodeId: dependency, itemId: queued.envelope.itemId, attempt: queued.envelope.attempt,
          claimGeneration: claim.claimGeneration, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
          implFingerprint: descriptor.contractFingerprint, writtenAt: now,
          output: { schemaHash: deriveSchemaHash(node.uses.output, 'output'), value: node.uses.output.parse(value) },
          provenance: Object.keys(value).map(path => ({ path, source: 'live', observedAt: now, originalObservedAt: now })),
        });
        repositories.runCheckpoints.insert(checkpoint);
        if (dependency === 'job-row' && expected.state === 'found') {
          const person = SearchPersonOrgOutputSchema.shape.results.element.parse({ emplId: input.emplId, name: 'Fixtureworker, Current',
            department: 'Fixture department', jobTitle: 'Fixture title', employeeStatus: expected.jobStatus, hdh: false, hrStatus: 'Terminated',
            startDate: '', effectiveDate: '', terminationDate: expected.terminationDate, terminationReason: '' });
          repositories.runCheckpoints.insert(RunCheckpointRecordSchema.parse({ ...checkpoint, nodeId: 'search-person',
            output: { schemaHash: deriveSchemaHash(SearchPersonOrgOutputSchema, 'output'), value: { results: [person],
              selection: { status: 'resolved', selected: person, candidateEids: [person.emplId] } } }, provenance: [],
          }));
        }
        return { state: 'resolved', nodeId: checkpoint.nodeId, checkpoint };
      });
      const built = buildRunResult(descriptor, running.run, evidence, { clock });
      return database.runLifecycle.terminalizeSuccess({ result: built.record, authorization: {
        kind: 'done', runId, workflowId: descriptor.id, attempt: built.record.attempt, descriptorVersion: descriptor.version,
        contractFingerprint: descriptor.contractFingerprint, expectedVersion: running.run.version, claim, authorizedAt: now,
        resultDigest: built.record.resultDigest,
      } }, built.authorization).run;
    });
    assert.ok(settled.lifecycle.state === 'terminal' && settled.lifecycle.outcome === 'done');
    if (expected.state === 'found') assert.deepEqual(readCrossCheckResult(database.authority, settled, descriptor),
      { state: 'found', fields: { eid: input.emplId, name: 'Fixtureworker, Current', date: expected.terminationDate } });

    let turns = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw new Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), outbound = JSON.stringify(request);
      assert.equal(outbound.includes(EXECUTOR_EID), false);
      assert.equal(outbound.includes(runId), false);
      const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(outbound)?.[1]; assert.ok(token);
      const last = request.input.at(-1);
      if (++turns === 2) {
        assert.ok(last !== undefined && 'type' in last && last.type === 'function_call_output');
        assert.deepEqual(z.object({ ucpathCheck: UcpathCheckResult }).parse(JSON.parse(last.output)).ucpathCheck, expected);
      }
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run', call_id: 'read_job_row',
        arguments: JSON.stringify({ run: token, payPath: null }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Job row read.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = createDashboardClient({ baseUrl: origin });
    assert.deepEqual(await send(clientDoor(client), { message: `Read the ${kind}`, subjectRef: `run_${runId}_${settled.version}` }),
      { state: 'answered', text: 'Job row read.' });
    assert.equal(turns, 2);
  });
});
