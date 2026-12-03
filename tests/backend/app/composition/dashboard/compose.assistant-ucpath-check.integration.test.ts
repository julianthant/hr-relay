import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { z } from "zod";
import { workflowModuleOf } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { buildRunResult } from "../../../../../src/backend/runs/lifecycle/run-result.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { UcpathReadEmergencyContacts } from "../../../../../src/models/systems/ucpath/read-emergency-contacts.js";
import { SearchPersonOrg } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { UcpathCheckResult } from "../../../../../src/models/workflows/ucpath-check/input.js";
import { deriveTraceId } from "../../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { descriptorRuntimeNodes, workflowTerminalResultExecution } from "../../../../../src/workflow-kit/workflow.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const job = { state: 'found', jobStatus: 'terminated', terminationDate: '09/01/2026' };
const transaction = { state: 'withdrawn', status: 'Withdrawn', savedDate: '06/10/26 9:12:34.123456AM' };
const contact = { name: 'Example Contact', relationship: 'Parent', primary: true, phone: '2025550100',
  address: { kind: 'explicit', fields: { address1: '1 Example Street', address2: null, city: 'Example', state: 'CA', postalCode: '90000', country: null } } };
const [personExample] = SearchPersonOrg.example.results; assert.ok(personExample);
const person = { ...personExample, emplId: EXECUTOR_EID, name: 'Example, Alex' };
const personSearch = { results: [person], selection: { status: 'resolved', selected: person, candidateEids: [person.emplId] } };
const persistedContacts = { ...UcpathReadEmergencyContacts.example.contacts, emplId: person.emplId,
  displayedName: person.name, rows: [{ kind: 'contact', rowIndex: 0, effect: contact }] };

it.each([
  ['job row', { emplId: EXECUTOR_EID, checkKind: 'job-row' }, 'job-row', { 'job-row': job }, job],
  ['transaction', { emplId: EXECUTOR_EID, checkKind: 'transaction', transactionNumber: 'T009000001' },
    'read-transaction', { 'read-transaction': transaction }, transaction],
  ['emergency contacts', { emplId: EXECUTOR_EID, checkKind: 'emergency-contacts' },
    'read-emergency-contacts', { 'find-contact-employee': personSearch, 'read-emergency-contacts': { contacts: persistedContacts } },
    { state: 'contacts-on-file', contacts: [{ name: contact.name, relationship: contact.relationship,
      phone: { type: 'Primary', number: contact.phone }, address: contact.address }] }],
] as const)('reads a settled UCPath %s through the served assistant', async (kind, input, nodeId, outputs, expected) => {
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
        return { state: 'resolved', nodeId: checkpoint.nodeId, checkpoint };
      });
      const built = buildRunResult(descriptor, running.run, evidence, clock);
      return database.terminalizeSuccess({ result: built.record, authorization: {
        kind: 'done', runId, workflowId: descriptor.id, attempt: built.record.attempt, descriptorVersion: descriptor.version,
        contractFingerprint: descriptor.contractFingerprint, expectedVersion: running.run.version, claim, authorizedAt: now,
        resultDigest: built.record.resultDigest,
      } }, built.authorization).run;
    });
    assert.ok(settled.lifecycle.state === 'terminal' && settled.lifecycle.outcome === 'done');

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
        arguments: JSON.stringify({ run: token }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Job row read.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = createDashboardClient({ baseUrl: origin });
    assert.deepEqual(await send(clientDoor(client), { message: `Read the ${kind}`, subjectRef: `run_${runId}_${settled.version}` }),
      { state: 'answered', text: 'Job row read.' });
    assert.equal(turns, 2);
  });
});
