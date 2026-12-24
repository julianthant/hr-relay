import { AssistantTransportRequestSchema, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { AssistantM1RespondEnvelopeSchema, assistantSessionAttribution, type AssistantDataTarget, type AssistantM1RespondEnvelope } from "../../../../../src/models/dashboard/assistant.js";
import { AssistantHistoryResultSchema } from '../../../../../src/models/dashboard/assistant.js';
import { z } from "zod";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { act, createElement } from "react";
import { withScopedDom } from "./compose.assistant-dom.js";
import { FIXTURE_ACTIVE_PROFILE_STATE } from "../../../../support/helpers/dashboard/profiles/fixture-profile-setup.js";
import { DashboardApp } from "../../../../../src/dashboard/app/dashboard-app.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { attributionOwnsCommand } from "../../../../../src/backend/app/composition/dashboard/assistant.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DASHBOARD_TAB_HEADER } from "../../../../../src/dashboard/client/transport.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { EXECUTOR_EID } from "../../../../support/helpers/phase1f-executor-harness.js";
import { ScriptedWorkerChild, scriptedWorkerSpawner } from "../../../../support/helpers/backend/fake-worker-port.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { buildRunResult } from "../../../../../src/backend/runs/lifecycle/run-result.js";
import { RunQueueProjection } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { ReadActiveStatus } from "../../../../../src/models/workflows/person-lookup/read-active-status.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../../../../support/helpers/run-integration-world.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { LOCAL_OPERATOR_ACTOR_ID, SourceSurfaceIdSchema } from "../../../../../src/rules/identity/ids.js";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import { createAssistantController, useAssistantController } from "../../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import { AssistantReplyParts } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import { createAssistantHistory } from "../../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { CommandExecutor, type CommandExecutionScope, type CommandOutcome } from "../../../../../src/dashboard/app/commands/command-executor.js";
import type { AssistantTypedProposalPorts } from "../../../../../src/backend/assistant/typed-proposals.js";
import { readFixtureAuthority } from "./compose.assistant-harness.js";

const submitProbe = vi.hoisted(() => ({ submit: undefined as undefined | AssistantTypedProposalPorts["submit"],
  tamper: undefined as undefined | ((attribution: Record<string, unknown>) => unknown), tampered: [] as unknown[] }));
vi.mock("../../../../../src/backend/assistant/typed-proposals.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../../src/backend/assistant/typed-proposals.js")>();
  return { ...actual, createAssistantTypedProposals: (ports: Parameters<typeof actual.createAssistantTypedProposals>[0]) => {
    submitProbe.submit = (command, attribution) => ports.submit(command, attribution);
    return actual.createAssistantTypedProposals({ ...ports, async submit(command, attribution) {
      const tamper = submitProbe.tamper; submitProbe.tamper = undefined;
      if (tamper !== undefined) submitProbe.tampered.push(await Promise.resolve().then(() => ports.submit(command, tamper(attribution) as never)).then(() => 'admitted', (error: unknown) => error));
      return ports.submit(command, attribution);
    } });
  } };
});

it.each(['person-lookup', 'ucpath-check'])('serves the %s read-only session after a lost reply in Queue and Logs with Stop', async workflowId => {
  const workers: ScriptedWorkerChild[] = [];
  await withServedAssistant(async ({ context, transport, origin, originalFetch, clock, post }) => {
    const served = createDashboardClient({ baseUrl: origin });
    assert.equal(context.database.authority.workerSlots.active(workflowId).length, 0);
    if (workflowId === 'ucpath-check') {
      const plan = await served.submitStartPlan({ workflowId, submissions: [{ emplId: EXECUTOR_EID, checkKind: 'job-row' }], dryRun: false,
        browserMode: 'headless', captureBrowserScreenshots: false });
      assert.equal(plan.planned.length, 1);
      const attemptedStart = CommandResultSchema.parse(await post('commands', { family: 'start', type: 'start-run',
        commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: 'dashboard',
        target: { workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }));
      assert.ok(attemptedStart.state === 'rejected' && attemptedStart.code === 'policy-refused', JSON.stringify(attemptedStart));
    }
    const deliveries: { messageId: string; kind: AssistantM1RespondEnvelope['kind'] }[] = [];
    const client = { ...served, async assistantRespond(...args: Parameters<typeof served.assistantRespond>) {
      const [request] = args;
      const envelope = await served.assistantRespond(...args);
      deliveries.push({ messageId: request.messageId, kind: envelope.kind });
      if (deliveries.length === 1) throw new Error('lost reply after the session started');
      return envelope;
    } };
    let turns = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      turns++;
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'start', arguments: JSON.stringify({ workflow: workflowId, entries: [EXECUTOR_EID] }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Started.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const openChat = async () => {
      const history = await createAssistantHistory(client as Required<typeof client>, { getItem: () => null, removeItem() {} },
        context.admission.profileBinding.profileId, new AbortController().signal);
      if (history.chats.read().length === 0) await history.chats.create();
      const chatId = history.chats.selectedId?.() ?? history.chats.read()[0]?.id; assert.ok(chatId);
      return { history, chatId };
    };
    const { history, chatId } = await openChat();
    const scope: CommandExecutionScope = { actorId: LOCAL_OPERATOR_ACTOR_ID, client, authority: {}, dayRequest: {} }, feedback: CommandOutcome[] = [];
    let outcomeReads = 0;
    const controller = createAssistantController(client, { authority: 'a', commands: { executor: new CommandExecutor(() => scope), scope, feedback: value => { feedback.push(value); } } }, {
      conversationId: chatId, read: () => history.read(chatId), retain: state => { history.retain(chatId, state); }, revision: () => history.revision(chatId),
      receipt: receipt => { history.receipt(receipt); }, local: text => history.local(chatId, text), async outcome(messageId) {
        if (++outcomeReads === 1) throw new Error('first history read unavailable');
        return history.outcome(chatId, messageId);
      },
      refresh: () => history.refresh(chatId), unsaved: () => { history.unsaved(); } });
    controller.action({ type: 'edit', value: workflowId === 'ucpath-check' ? `Run ucpath-check for ${EXECUTOR_EID}` : `Look up ${EXECUTOR_EID}` });
    controller.action({ type: 'send' });
    await vi.waitFor(() => assert.equal(controller.snapshot().turn.state, 'failed'), { timeout: 30_000, interval: 50 });
    assert.equal(controller.snapshot().sessions?.length ?? 0, 0);
    controller.action({ type: 'retry' });
    await vi.waitFor(() => assert.ok(controller.snapshot().sessions?.[0]?.stop), { timeout: 30_000, interval: 50 });
    const [accepted] = deliveries; assert.ok(accepted);
    assert.deepEqual(deliveries, [{ messageId: accepted.messageId, kind: 'result' }, { messageId: accepted.messageId, kind: 'delivery' }]);
    const chip = controller.snapshot().sessions?.[0]; assert.ok(chip?.stop);
    const { runId, stop } = chip;

    const assertConversationProjection = async () => {
      const projectOnMain = vi.spyOn(RunQueueProjection.prototype, 'queueSurface');
      try {
        const conversation = served.assistantConversation?.bind(served); assert.ok(conversation);
        const current = (await conversation(chatId)).sessions.find(session => session.runId === runId);
        assert.ok(current?.stop);
        assert.equal(current.stop.descriptor.expectedVersion, current.rowRevision);
        assert.equal(current.label, chip.label);
        assert.equal(projectOnMain.mock.calls.some(([projected]) => projected === runId), false, 'Assistant projected the Queue row on the BFF thread');
      } finally {
        projectOnMain.mockRestore();
      }
    };
    await assertConversationProjection();

    const starts = context.database.authority.assistantProposals.sessions;
    const commandId = z.object({ id: z.string() }).array().parse(readFixtureAuthority(context, database =>
      database.prepare("SELECT id FROM commands WHERE family='start' AND json_extract(request_json,'$.source')='assistant'").all()));
    const [startId] = commandId; assert.equal(commandId.length, 1); assert.ok(startId);
    const claimed = starts.byCommand(startId.id), start = context.database.authority.commands.get(startId.id); assert.ok(claimed); assert.ok(start);
    assert.deepEqual(claimed.outcome, { state: 'started', runIds: [runId] });
    assert.equal(claimed.claim.dryRun, false);
    assert.equal(claimed.claim.command.target.workflowId, workflowId);

    await vi.waitFor(() => assert.equal(workers.length, 1, 'Assistant start launches a worker from an empty pool'), { timeout: 10_000, interval: 50 });
    assert.deepEqual(context.database.authority.workerSlots.active(workflowId).map(slot => slot.workerId), workers.map(worker => worker.workerId));
    const owned = assistantSessionAttribution(claimed.claim), profileId = context.admission.profileBinding.profileId, store = context.database.authority.assistantProposals;
    assert.equal(attributionOwnsCommand(store, start, owned, profileId), true);
    const submit = submitProbe.submit; assert.ok(submit);
    const audits = context.database.authority.commandAudits.findByCommand(start.commandId);
    for (const wrong of [{ ...owned, conversationId: randomUUID() }, { ...owned, acceptedMessageId: randomUUID() }, { ...owned, binding: { kind: 'session' as const, actionId: randomUUID() } },
      { ...owned, profileId: randomUUID() }, { ...owned, binding: { kind: 'proposal' as const, proposalId: randomUUID(), rowId: randomUUID() } }, { kind: 'unrecorded' as const }]) {
      await assert.rejects(async () => submit(start, wrong), (error: unknown) => error instanceof AssistantToolRefusal && error.code === 'ASSISTANT_PROPOSAL_REFUSED', JSON.stringify(wrong));
    }
    await assert.rejects(async () => submit({ ...start, source: SourceSurfaceIdSchema.parse('dashboard') }, owned), AssistantToolRefusal);
    assert.deepEqual(context.database.authority.commandAudits.findByCommand(start.commandId), audits);

    const day = await client.dashboardDay(searchPartitionDay(new Date(clock.now().toISOString())));
    const row = day.queueSurfaces.find(surface => surface.runId === runId); assert.ok(row, 'queue row');
    assert.deepEqual(row.startedBy, { kind: 'assistant', readOnly: true });
    const { actor } = await served.bootstrap(), line = `Started by the assistant for ${actor.label} · read only`;
    const openRun = workflowId === 'ucpath-check' ? `&run=${runId}` : '';
    const appClient = createDashboardClient({ baseUrl: origin, fetchImpl: async (input, init) => new URL(input).pathname === '/api/v1/profile/state'
      ? Response.json(FIXTURE_ACTIVE_PROFILE_STATE) : originalFetch(input, init) });
    await withScopedDom({ html: '<!doctype html><body><div id="root"></div></body>', url: `${origin}/?day=${day.day}${openRun}`, locks: true, resizeObserver: true },
      () => createElement(DashboardClientProvider, { client: appClient, children: createElement(DashboardApp) }), async ({ dom }) => {
        if (workflowId === 'person-lookup') await vi.waitFor(() => assert.ok(dom.window.document.querySelector('[data-queue-open]')), { timeout: 20_000, interval: 100 });
        if (workflowId === 'person-lookup') await act(async () => { dom.window.document.querySelector<HTMLElement>(`[data-queue-open]`)?.click(); });
        await vi.waitFor(() => assert.match(dom.window.document.querySelector('.dashboard-queue-column')?.textContent ?? '', new RegExp(line)), { timeout: 20_000, interval: 100 });
        await vi.waitFor(() => assert.match(dom.window.document.querySelector('.dashboard-log-column')?.textContent ?? '', new RegExp(line)), { timeout: 30_000, interval: 100 });
      });
    const logs = await originalFetch(`${origin}/api/v1/runs/${runId}`, { headers: { [DASHBOARD_TAB_HEADER]: randomUUID() } });
    assert.equal(logs.status, 200); assert.equal(RunDetailWireSchema.parse(await logs.json()).header.runId, runId);

    const stopSession = async () => {
      await controller.stop(stop);
      assert.equal(feedback.at(-1)?.kind, 'confirmed', JSON.stringify(feedback));
      const after = context.database.authority.runs.get(runId); assert.ok(after);
      assert.ok(after.lifecycle.state === 'terminal' && after.lifecycle.outcome === 'cancelled', JSON.stringify(after.lifecycle));
      assert.equal(controller.snapshot().sessions?.find(session => session.runId === runId)?.stop ?? null, null);
      controller.retire();
    };
    await stopSession();
  }, { spawn: scriptedWorkerSpawner(workers) });
});

it.each([
  { timing: 'after Running paints', label: 'Done' },
  { timing: 'before the start reply settles', label: 'Done' },
  { timing: 'after an interruption', label: 'Stopped' },
])('updates the open Assistant card to $label $timing', async ({ timing, label }) => {
  await withServedAssistant(async ({ context, transport, origin, clock }) => {
    const client = createDashboardClient({ baseUrl: origin }), abort = new AbortController();
    const assistantHistory = client.assistantHistory?.bind(client), assistantConversation = client.assistantConversation?.bind(client);
    const assistantHistoryWrite = client.assistantHistoryWrite?.bind(client);
    assert.ok(assistantHistory && assistantConversation && assistantHistoryWrite);
    const history = await createAssistantHistory({ assistantHistory, assistantConversation, assistantHistoryWrite }, { getItem: () => null, removeItem() {} }, context.admission.profileBinding.profileId, abort.signal);
    const chatId = history.chats.selectedId?.(); assert.ok(chatId);
    const { database } = context, { runs, runCheckpoints, workerSlots } = database.authority;
    const workflow = personLookupDescriptor.id;
    function takeRun() {
      const [slot] = workerSlots.active(workflow); assert.ok(slot);
      const { workerId } = slot, now = clock.now().toISOString();
      const claimed = runs.claimNext({ workflow, workerId, now }); assert.ok(claimed.state === 'claimed');
      const { runId } = claimed.run.envelope, claim = { workerId, claimGeneration: claimed.run.claimGeneration };
      const times = { workerId, claimedAt: now, heartbeatAt: now };
      const validating = runs.transition({ runId, expectedVersion: claimed.run.version, now, claim, lifecycle: { state: 'validating', ...times } });
      assert.ok(validating.state === 'applied');
      const running = runs.transition({ runId, expectedVersion: validating.run.version, now, claim, lifecycle: { state: 'running', currentNodeId: 'active-status', ...times } });
      assert.ok(running.state === 'applied');
      return running.run;
    }
    function finish(run: ReturnType<typeof takeRun>) {
      assert.ok(run.lifecycle.state === 'running');
      const { envelope } = run, now = clock.now().toISOString();
      const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: workflow, itemId: envelope.itemId, runId: envelope.runId,
        nodeId: 'active-status', attempt: envelope.attempt, claimGeneration: run.claimGeneration,
        output: { schemaHash: deriveSchemaHash(ReadActiveStatus.output, 'output'), value: PERSON_LOOKUP_ACTIVE },
        descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint, implFingerprint: envelope.configFingerprint,
        provenance: [{ path: 'state', source: 'derived', observedAt: now, originalObservedAt: now }], writtenAt: now });
      const identity = personLookupTerminalIdentityEvidence(run);
      for (const entry of identity) if (entry.state === 'resolved') runCheckpoints.insert(entry.checkpoint);
      runCheckpoints.insert(checkpoint);
      const built = buildRunResult(personLookupDescriptor, run, [...identity, { state: 'resolved', nodeId: 'active-status', checkpoint },
        { state: 'not-run', nodeId: 'crm-dates', reason: 'condition-false' }], { clock });
      const { runId, workflowId, attempt, descriptorVersion, contractFingerprint, resultDigest } = built.record;
      const result = database.runLifecycle.terminalizeSuccess({ result: built.record, authorization: { kind: 'done', runId, workflowId, attempt, descriptorVersion,
        contractFingerprint, resultDigest, expectedVersion: run.version, authorizedAt: now,
        claim: { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration } } }, built.authorization);
      assert.equal(result.state, 'applied');
    }
    transport.setResponse(init => {
      assert.ok(typeof init.body === 'string');
      const { model, input } = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), last = input.at(-1);
      if (last !== undefined && 'type' in last && last.type === 'function_call_output') {
        const { runs: [token] } = z.strictObject({ runs: z.array(z.string()).length(1) }).parse(JSON.parse(last.output));
        if (timing === 'before the start reply settles') finish(takeRun());
        return new Response(completedResponseStream([{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: `Started ${token}.` }] }], model, 'resp_run_status_reply'), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(completedResponseStream([{ type: 'function_call', namespace: 'relay', name: 'start_session', call_id: 'start', status: 'completed',
        arguments: JSON.stringify({ workflow, entries: [EXECUTOR_EID] }) }], model, 'resp_run_status_start'), { headers: { 'Content-Type': 'text/event-stream' } });
    });

    let controller!: ReturnType<typeof useAssistantController>, opened: AssistantDataTarget | undefined;
    function OpenConversation() {
      controller = useAssistantController(client, 'run-card-test', { shellMounted: false, chatId, history, readModels: false });
      const parts = controller.state.messages.flatMap(message => message.parts ?? []);
      const sessions = new Map(controller.state.sessions?.map(session => [session.runId, session]));
      return createElement(AssistantReplyParts, { parts, sessions, onOpen: target => { opened = target; }, onStop() {} });
    }
    await withScopedDom({ html: '<!doctype html><div id="root"></div>', url: origin, beforeUnmount: () => { abort.abort(); } }, () => createElement(OpenConversation), async ({ host }) => {
      const card = () => host.querySelector('.reply-session');
      const waitForStatus = async (status: string) => vi.waitFor(async () => {
        await act(async () => {});
        assert.equal(card()?.querySelector('small')?.textContent, status);
      }, { timeout: 8_000, interval: 50 });
      await act(async () => { controller.onAction({ type: 'edit', value: `Look up ${EXECUTOR_EID}` }); controller.onAction({ type: 'send' }); });
      if (timing !== 'before the start reply settles') {
        await waitForStatus('Queued');
        assert.ok(card()?.querySelector('.reply-spinner'));
        assert.equal(card()?.querySelector('button')?.textContent, 'Stop');
        const running = takeRun();
        await waitForStatus('Running');
        if (label === 'Done') finish(running);
        else {
          assert.ok(running.lifecycle.state === 'running');
          const now = clock.now().toISOString();
          const stopped = runs.transition({ runId: running.envelope.runId, expectedVersion: running.version, now,
            claim: { workerId: running.lifecycle.workerId, claimGeneration: running.claimGeneration }, lifecycle: { state: 'terminal', outcome: 'interrupted', endedAt: now } });
          assert.equal(stopped.state, 'applied');
        }
      }
      await waitForStatus(label);
      assert.ok(card()?.querySelector('.reply-spinner, button') === null);
      const [run] = runs.listByWorkflow(workflow); assert.ok(run?.runNumber);
      const link = host.querySelector<HTMLAnchorElement>('a.reply-link'); assert.ok(link);
      assert.equal(link.textContent, `Person Lookup #${String(run.runNumber)} · EID ${EXECUTOR_EID}`);
      await act(async () => link.click());
      assert.deepEqual(opened, { kind: 'run', runId: run.envelope.runId, day: searchPartitionDay(new Date(run.envelope.enqueuedAt)), section: 'logs' });
    });
  }, { spawn: request => new ScriptedWorkerChild(7001, request, { ready: true, exitOnStop: true, reply: () => ({ state: 'done', result: null }) }) },
  healthyRuntimePreflightRunners, (context, clock) => {
    context.database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, personLookupDescriptor.id, 1, clock.now().toISOString()));
  });
});

it.each([
  { workflow: "person-lookup", entry: EXECUTOR_EID, message: `Prepare a Lookup for ${EXECUTOR_EID}.` },
  { workflow: "separations", entry: "4502", message: "Start Separations for 4502." },
])('runs a $workflow proposal row only under the attribution of the yes that answered it', async ({ workflow, entry, message }) => {
  await withServedAssistant(async ({ context, transport, origin }) => {
    const client = createDashboardClient({ baseUrl: origin });
    let turns = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      turns++;
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'propose_workflow_start', call_id: 'propose', arguments: JSON.stringify({ workflow, entries: [entry], dryRun: false }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'The plan is ready for review.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const conversationId = randomUUID();
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({ operation: 'create', conversationId, title: 'Chat' })).state, 'saved');
    const proposed = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({ conversationId, expectedRevision: 1, messageId: randomUUID(), message }));
    assert.ok(proposed.kind === 'result' && proposed.result.state === 'answered' && proposed.receipt !== undefined, JSON.stringify(proposed));
    const store = context.database.authority.assistantProposals, open = store.open(conversationId); assert.ok(open);

    submitProbe.tampered.length = 0;
    submitProbe.tamper = attribution => ({ ...attribution, acceptedMessageId: randomUUID() });
    const yesId = randomUUID();
    const answered = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({ conversationId, expectedRevision: proposed.receipt.revision, messageId: yesId, message: 'yes' }));
    assert.ok(answered.kind === 'result' && answered.result.state === 'answered', JSON.stringify(answered));
    assert.equal(submitProbe.tampered.length, 1);
    const [refusal] = submitProbe.tampered;
    assert.ok(refusal instanceof AssistantToolRefusal && refusal.code === 'ASSISTANT_PROPOSAL_REFUSED', String(refusal));

    const record = store.read(open.snapshot.id); assert.ok(record);
    assert.deepEqual(record.lifecycle, { state: 'answered', answerMessageId: yesId });
    const [row] = record.rows; assert.ok(row?.result.state === 'applied', JSON.stringify(record.rows));
    const starts = z.object({ id: z.string() }).array().parse(readFixtureAuthority(context, database =>
      database.prepare("SELECT id FROM commands WHERE family='start' AND json_extract(request_json,'$.source')='assistant'").all()));
    assert.deepEqual(starts.map(start => start.id), [row.result.commandId]);
    assert.ok(answered.result.reply.parts.some(part => part.kind === 'session'));
  }, { spawn: request => new ScriptedWorkerChild(7002, request, { ready: false, exitOnStop: true, reply: () => ({ state: 'done', result: null }) }) });
});
