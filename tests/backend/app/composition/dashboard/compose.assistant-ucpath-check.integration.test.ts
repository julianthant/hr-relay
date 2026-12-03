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
import { UcpathReadExactTransaction } from "../../../../../src/models/systems/ucpath/read-exact-transaction.js";
import { ReadUcpathCheckJobRow } from "../../../../../src/models/workflows/ucpath-check/read-job-row.js";
import { UcpathCheckResult } from "../../../../../src/models/workflows/ucpath-check/input.js";
import { deriveTraceId } from "../../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

it.each([
  ['job row', { emplId: EXECUTOR_EID, checkKind: 'job-row' }, 'job-row', 'read-transaction', ReadUcpathCheckJobRow.output,
    { state: 'found', jobStatus: 'terminated', terminationDate: '09/01/2026' }],
  ['transaction', { emplId: EXECUTOR_EID, checkKind: 'transaction', transactionNumber: 'T009000001' }, 'read-transaction', 'job-row',
    UcpathReadExactTransaction.output, { state: 'withdrawn', status: 'Withdrawn', savedDate: '06/10/26 9:12:34.123456AM' }],
] as const)('reads a settled UCPath %s through the served assistant', async (_kind, input, nodeId, skippedNodeId, schema, value) => {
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
      const checkpoint = RunCheckpointRecordSchema.parse({
        workflowId: descriptor.id, runId, nodeId, itemId: queued.envelope.itemId, attempt: queued.envelope.attempt,
        claimGeneration: claim.claimGeneration, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
        implFingerprint: descriptor.contractFingerprint, writtenAt: now,
        output: { schemaHash: deriveSchemaHash(schema, 'output'), value },
        provenance: Object.keys(value).map(path => ({ path, source: 'live', observedAt: now, originalObservedAt: now })),
      });
      repositories.runCheckpoints.insert(checkpoint);
      const built = buildRunResult(descriptor, running.run, [
        { state: 'resolved', nodeId: checkpoint.nodeId, checkpoint },
        { state: 'not-run', nodeId: skippedNodeId, reason: 'condition-false' },
      ], clock);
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
        assert.deepEqual(z.object({ ucpathCheck: UcpathCheckResult }).parse(JSON.parse(last.output)).ucpathCheck, value);
      }
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run', call_id: 'read_job_row',
        arguments: JSON.stringify({ run: token }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Job row read.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = createDashboardClient({ baseUrl: origin });
    assert.deepEqual(await send(clientDoor(client), { message: 'Read the job row', subjectRef: `run_${runId}_${settled.version}` }),
      { state: 'answered', text: 'Job row read.' });
    assert.equal(turns, 2);
  });
});
