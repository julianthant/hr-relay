import { createDashboardCommandService } from "../../../../../src/backend/runs/commands/command-service.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { runWatchScenario } from "../../../assistant/scenarios/run-watch.js";
import { replyText } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantHistoryResultSchema } from '../../../../../src/models/dashboard/assistant.js';
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { EXECUTOR_EID } from "../../../../support/helpers/phase1f-executor-harness.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { seedAssistantReadRun } from "./compose.assistant-harness.js";

it(runWatchScenario.name, async () => {
  await withServedAssistant(async fixture => {
    const { origin, transport, clock, post } = fixture, { run, subjectRef } = seedAssistantReadRun(fixture);
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID();
    assert.equal((await client.assistantHistoryWrite?.({ operation: 'create', conversationId, title: 'Run watch' }))?.state, 'saved');
    let calls = 0, watchRequestTokens = 0;
    transport.setResponse(init => {
      assert.ok(typeof init.body === 'string');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      if (init.body.includes('Tell me when this run started.')) {
        const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(init.body)?.[1];
        assert.ok(token);
        return new Response(completedResponseStream([{ type: 'function_call', namespace: 'relay', name: 'change_run_watch', call_id: 'refused_watch',
          status: 'completed', arguments: JSON.stringify({ run: token }) }], request.model, 'resp_refused_watch'), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      calls++;
      let output: unknown[];
      if (calls === 1) {
        assert.ok(request.tools[0]?.tools.some(tool => tool.name === 'change_run_watch'));
        assert.equal(init.body.includes(run.envelope.runId), false);
        const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(init.body)?.[1];
        assert.ok(token);
        watchRequestTokens = Math.ceil(Buffer.byteLength(init.body) / 4);
        output = [{ type: 'function_call', namespace: 'relay', name: 'change_run_watch', call_id: 'watch', status: 'completed',
          arguments: JSON.stringify({ run: token }) }];
      } else if (calls === 2) {
        output = [{ type: 'function_call', namespace: 'relay', name: 'propose_workflow_start', call_id: 'propose', status: 'completed',
          arguments: JSON.stringify({ workflow: 'person-lookup', entries: [EXECUTOR_EID], dryRun: false }) }];
      } else {
        assert.equal(calls, 3, 'a watch event or typed yes made a provider request');
        output = [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'The plan is ready for review.' }] }];
      }
      return new Response(completedResponseStream(output, request.model, `resp_watch_${String(calls)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const respond = (message: string, expectedRevision: number, selected?: string) => client.assistantRespond({ conversationId, expectedRevision, message,
      messageId: randomUUID(), ...(selected === undefined ? {} : { subjectRef: selected }) });
    assert.deepEqual(await send(clientDoor(client), { message: 'Tell me when this run started.', subjectRef }),
      { state: 'refused', code: 'ASSISTANT_WATCH_TARGET_REQUIRED', message: 'Which run or batch should I watch or unwatch?' });
    const subscribed = await respond(runWatchScenario.message, 1, subjectRef);
    assert.ok(subscribed.kind === 'result' && subscribed.result.state === 'answered' && subscribed.receipt);
    assert.equal(replyText(subscribed.result.reply.parts), runWatchScenario.reply);
    console.info(`assistant-scenario | ${runWatchScenario.name} | ${String(watchRequestTokens)} | ${String(watchRequestTokens)}`);
    assert.ok(watchRequestTokens > 0 && watchRequestTokens <= runWatchScenario.budget.largestRequest && watchRequestTokens <= runWatchScenario.budget.total);

    const proposed = await respond(`Start Person Lookup for ${EXECUTOR_EID}.`, subscribed.receipt.revision);
    assert.ok(proposed.kind === 'result' && proposed.result.state === 'answered');
    const proposal = fixture.context.database.authority.assistantProposals.open(conversationId);
    assert.ok(proposal);
    const providerCalls = transport.calls.length;
    const cancelAndReadWatchEvent = async () => {
      assert.equal((await client.assistantHistory?.())?.watchEvents?.length, 0);
      assert.equal(CommandResultSchema.parse(await post('commands', { commandId: randomUUID(), requestedAt: clock.now().toISOString(),
        requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: 'queue-row', family: 'run', type: 'cancel', target: { runId: run.envelope.runId, expectedVersion: run.version } })).state, 'applied');

      const event = await vi.waitFor(async () => {
        const history = await client.assistantHistory?.();
        assert.equal(history?.watchEvents?.length, 1);
        const event = history?.watchEvents?.[0]; assert.ok(event);
        return event;
      }, { timeout: 10_000, interval: 50 });
      assert.equal(event.conversationId, conversationId);
      assert.equal(event.state, 'finished');
      assert.deepEqual(event.target, { kind: 'run', runId: run.envelope.runId, day: searchPartitionDay(new Date(run.envelope.enqueuedAt)), section: 'logs' });
      const chat = await client.assistantConversation?.(conversationId); assert.ok(chat);
      const caption = chat.messages.at(-1); assert.ok(caption);
      assert.equal(caption.id, event.id);
      assert.equal(caption.payload.recording.kind, 'run-watch');
      assert.deepEqual(caption.payload.parts, [{ kind: 'text', runs: [{ kind: 'plain', text: `${event.title}. ` }, { kind: 'link', label: 'View run', target: event.target }] }]);
      assert.equal(transport.calls.length, providerCalls);
      return { event, chat };
    };
    const { event, chat } = await cancelAndReadWatchEvent();

    const answered = await respond('yes', chat.revision);
    assert.ok(answered.kind === 'result' && answered.result.state === 'answered');
    assert.equal(fixture.context.database.authority.assistantProposals.read(proposal.snapshot.id)?.lifecycle.state, 'answered');
    assert.equal(transport.calls.length, providerCalls);
    assert.deepEqual((await client.assistantHistory?.())?.watchEvents, [event]);
  }, { spawn: request => new ScriptedWorkerChild(7002, request, { ready: false, exitOnStop: true, reply: () => ({ state: 'done', result: null }) }) });
}, 45_000);

it("delivers applied Cancel before the awakened chain waiter settles its reply", async () => {
  const runId = randomUUID(), commandId = randomUUID();
  const changed = Promise.withResolvers<void>();
  const events: string[] = [];
  const unexpected = (): never => { throw new Error("Unexpected command route"); };
  const commands = createDashboardCommandService({
    kernel: {
      execute: () => CommandResultSchema.parse({ state: "applied", commandId, affectedTargets: [{ family: "run", runId }] }),
      executeStart: unexpected, executeWorkerPool: unexpected, executeAssistantModelPreference: unexpected,
      assistantAvailability: unexpected, assistantManifest: unexpected,
    },
    projection: { ingestAuthority: unexpected, refreshRun(id) { assert.equal(id, runId); changed.resolve(); } },
  });
  const waiter = changed.promise.then(() => { events.push("observed cancellation"); });
  const reply = waiter.then(() => { events.push("settled reply"); });
  const result = await commands.submit({ commandId, requestedAt: "2026-11-08T12:00:00.000Z", requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "dashboard", family: "run", type: "cancel", target: { runId, expectedVersion: 1 } });
  assert.equal(result.state, "applied");
  events.push("stop chain");
  await reply;
  assert.deepEqual(events, ["observed cancellation", "stop chain", "settled reply"]);
});

it('serves the run a chain started and stops the whole chain through the guarded Cancel of that run', async () => {
  await withServedAssistant(async ({ context, transport, origin, originalFetch, clock, post }) => {
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID(), abort = new AbortController();
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({ operation: 'create', conversationId, title: 'Chat' })).state, 'saved');
    let calls = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      assert.ok(request.tools[0]?.tools.some(tool => tool.name === 'propose_chain'));
      calls++;
      const output = [{ type: 'function_call', namespace: 'relay', name: 'propose_chain', call_id: 'chain', status: 'completed',
        arguments: JSON.stringify({ steps: [{ kind: 'session', workflow: 'person-lookup', entry: EXECUTOR_EID },
          { kind: 'lookup', query: 'Second synthetic lookup' }] }) }];
      return new Response(completedResponseStream(output, request.model, 'resp_chain'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const sending = client.assistantRespond({ conversationId, expectedRevision: 1, messageId: randomUUID(), message: `Look up ${EXECUTOR_EID} and then look up someone else.` }, abort.signal);
    try {
      const started = await vi.waitFor(async () => {
        const view = await client.assistantConversation?.(conversationId);
        assert.ok(view);
        assert.equal(view?.chain?.state, 'running');
        const [run] = view.sessions;
        assert.equal(run?.workflow, 'Person Lookup');
        assert.equal(run.target.runId, run.runId);
        return run;
      }, { timeout: 30_000, interval: 50 });
      const queued = context.database.authority.runs.get(started.runId);
      assert.ok(queued);
      const command = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
        source: 'queue', family: 'run', type: 'cancel', target: { runId: started.runId, expectedVersion: queued.version } };
      const foreign = await originalFetch(`${origin}/api/v1/commands`, { method: 'POST', headers: { Origin: 'https://foreign.invalid', 'Content-Type': 'application/json' },
        body: JSON.stringify(command) });
      assert.equal(foreign.status, 403);
      assert.equal(context.database.authority.assistantChains.latest(conversationId)?.state, 'running');
      assert.equal(CommandResultSchema.parse(await post('commands', command)).state, 'applied');
      const stopped = await sending;
      assert.ok(stopped.kind === 'result' && stopped.result.state === 'answered');
      assert.match(replyText(stopped.result.reply.parts), /\nStopped\.$/u);
      const chain = context.database.authority.assistantChains.latest(conversationId);
      assert.equal(chain?.state, 'stopped');
      assert.deepEqual(chain.steps.map(step => step.state), ['stopped', 'pending']);
      assert.equal(calls, 1);
      const record = context.database.authority.runs.get(started.runId);
      assert.ok(record?.lifecycle.state === 'terminal' && record.lifecycle.outcome === 'cancelled');
      await vi.waitFor(async () => {
        const history = await client.assistantHistory?.();
        assert.deepEqual(history?.watchEvents?.map(event => [event.conversationId, event.target.runId, event.state]), [[conversationId, started.runId, 'finished']]);
        assert.equal((await client.assistantConversation?.(conversationId))?.messages.filter(row => row.payload.recording.kind === 'run-watch').length, 1);
      }, { timeout: 10_000, interval: 50 });
      assert.equal(calls, 1);
    } finally {
      abort.abort();
      await sending.catch(() => undefined);
    }
  }, { spawn: request => new ScriptedWorkerChild(7002, request, { ready: false, exitOnStop: true, reply: () => ({ state: 'done', result: null }) }) });
}, 45_000);

it('starts with an interrupted chain stopped and resumes only on an explicit Retry', async () => {
  const conversationId = randomUUID(), id = randomUUID(), stepId = randomUUID();
  await withServedAssistant(async ({ context, transport, origin }) => {
    transport.setResponse(() => { throw new Error('Retry must not call the model'); });
    const client = createDashboardClient({ baseUrl: origin });
    const before = await client.assistantConversation?.(conversationId);
    assert.ok(before);
    assert.equal(before.chain?.state, 'stopped');
    assert.match(replyText(before.chain.parts), /Stopped/u);
    assert.equal(context.database.authority.assistantChains.read(id)?.steps[0]?.events.length, 2);
    const result = await client.assistantRespond({ conversationId, expectedRevision: before.revision,
      messageId: randomUUID(), message: 'retry' });
    assert.ok(result.kind === 'result' && result.result.state === 'answered');
    assert.equal(context.database.authority.assistantChains.read(id)?.state, 'done');
    assert.deepEqual(context.database.authority.assistantChains.read(id)?.steps[0]?.events.map(event => event.phase),
      ['started', 'stopped', 'started', 'done']);
  }, undefined, undefined, (context, clock) => {
    const at = clock.now().toISOString(), { assistantChains, assistantHistory } = context.database.authority;
    assert.equal(assistantHistory.apply({ operation: 'create', conversationId, title: 'Chat' }, at).state, 'saved');
    const chain = assistantChains.create({ id, conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID, at,
      steps: [{ id: stepId, kind: 'read-only', operation: { kind: 'lookup', query: ['Missing synthetic person'] } }] });
    assistantChains.recordProgress({ id, expectedRevision: chain.revision, at, state: 'running',
      step: { id: stepId, state: 'running', event: { phase: 'started' } } });
  });
});
