import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { faultAuthoritySnapshot, assertHttpFaultOnly, assertOnlyLoopStallWrites } from "../../../../support/helpers/backend/http-route-harness.js";
import { AssistantM1RespondEnvelopeSchema } from "../../../../../src/models/dashboard/assistant.js";
import { replyText } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantHistoryResultSchema, AssistantModelPreferenceViewSchema } from '../../../../../src/models/dashboard/assistant.js';
import { z } from "zod";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { createElement } from "react";
import { snapshotScopedDomGlobals, withScopedDom } from "./compose.assistant-dom.js";
import * as workerCapacity from "../../../../../src/backend/runs/commands/run-worker-capacity.js";
import * as assistantComposition from "../../../../../src/backend/app/composition/dashboard/assistant.js";
import { buildRunDetail } from "../../../../../src/backend/runs/queries/run-detail.js";
import { ASSISTANT_FAILURES } from "../../../../../src/models/dashboard/assistant.js";
import { derivePersistedSettingsFingerprint, deriveSettingsPatchFingerprint, mergeSettingsPatch, SETTINGS_SCHEMA_HASH } from "../../../../../src/models/config/settings.js";
import { CommandResultSchema, deriveSettingsCommandFingerprint, SettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DASHBOARD_TAB_HEADER } from "../../../../../src/dashboard/client/transport.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { EXECUTOR_EID } from "../../../../support/helpers/phase1f-executor-harness.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { LOCAL_OPERATOR_ACTOR_ID, WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import { readFixtureAuthority, seedAssistantReadRun } from "./compose.assistant-harness.js";

vi.mock("../../../../../src/backend/runs/commands/run-worker-capacity.js", async importOriginal => {
  const actual = await importOriginal<typeof workerCapacity>();
  return { ...actual, createRunWorkerCapacity: vi.fn(actual.createRunWorkerCapacity) };
});

it('serves the read tools through authenticated composition without private provider input or command effects', async () => {
  using pluginComposition = vi.spyOn(assistantComposition, 'createAssistantPluginDeps');
  await withServedAssistant(async fixture => {
    const { context, transport, origin, originalFetch } = fixture, { run, title, subjectRef } = seedAssistantReadRun(fixture);
    const tabId = randomUUID();
    const client = createDashboardClient({ baseUrl: origin });
    const response = await originalFetch(`${origin}/api/v1/runs/${run.envelope.runId}`, { headers: { [DASHBOARD_TAB_HEADER]: tabId } });
    const wire = await response.text();
    assert.equal(response.status, 200, wire);
    const detail = RunDetailWireSchema.parse(JSON.parse(wire));
    assert.equal(detail.timeline.events.length, 12, wire);
    const mainRunDetail = pluginComposition.mock.lastCall?.[0].runDetail;
    assert.ok(mainRunDetail);
    await vi.waitFor(() => assert.equal(buildRunDetail(mainRunDetail, run.envelope.runId).timeline.events.length, 12));
    const ask = (message: string, selected?: string) => send(clientDoor(client), { message, ...(selected === undefined ? {} : { subjectRef: selected }) });
    const outputs: unknown[] = [];
    let turns = 0;
    transport.setResponse(init => {
      assert.equal(typeof init.body, 'string'); if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), outbound = JSON.stringify(request);
      for (const value of [run.envelope.runId, run.envelope.traceId, subjectRef, title, EXECUTOR_EID]) assert.equal(outbound.includes(value), false, value);
      assert.deepEqual(request.tools.map(namespace => namespace.name), ['relay']);
      const last = request.input.at(-1);
      if (last !== undefined && 'type' in last && last.type === 'function_call_output') outputs.push(JSON.parse(last.output));
      const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(outbound)?.[1]; assert.ok(token);
      turns++;
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run', call_id: 'read_run', arguments: JSON.stringify({ run: token, payPath: null }), status: 'completed' }]
        : turns === 2 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run_logs', call_id: 'read_logs', arguments: JSON.stringify({ run: token, last: 5 }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `${token} is ${detail.header.status}.` }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const durable = () => readFixtureAuthority(context, database => ({
      chats: database.prepare('SELECT * FROM assistant_chats ORDER BY id').all(), actions: database.prepare('SELECT * FROM assistant_actions ORDER BY id').all(),
      commands: database.prepare('SELECT * FROM commands ORDER BY id').all(), audits: database.prepare('SELECT * FROM command_audits ORDER BY id').all(),
    }));
    const before = durable();
    assert.deepEqual(await ask('Explain this run', subjectRef), { state: 'answered', text: `Person Lookup · EID ${EXECUTOR_EID} is ${detail.header.status}.` });
    assert.equal(turns, 3);
    const [read, logs] = outputs;
    assert.deepEqual(z.object({ status: z.string(), version: z.number(), attempt: z.number(), workflow: z.string() }).parse(read),
      { status: detail.header.status, version: detail.rowRevision, attempt: detail.header.attempt, workflow: detail.header.workflowId });
    assert.deepEqual(z.strictObject({ total: z.number(), steps: z.array(z.unknown()) }).parse(logs),
      { total: 12, steps: detail.timeline.events.slice(-5).map(event => ({ at: event.at, label: event.label, stepLabel: 'Search for person', state: event.state, skipped: event.notRun.state === 'present' ? event.notRun.reason : null })) });
    const foreign = await originalFetch(`${origin}/api/v1/assistant/respond`, { method: 'POST', headers: { Origin: 'https://foreign.invalid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: randomUUID(), expectedRevision: 1, messageId: randomUUID(), message: 'run status', subjectRef }) });
    assert.equal(foreign.status, 403); assert.equal(turns, 3);
    assert.deepEqual(durable(), before);
    assert.deepEqual(context.database.authority.runs.get(run.envelope.runId), run);
  });
});

it('refuses an old selected-run revision before reading out the newer run', async () => {
  await withServedAssistant(async fixture => {
    const { context, transport, origin, clock } = fixture, { run, subjectRef } = seedAssistantReadRun(fixture), client = createDashboardClient({ baseUrl: origin });
    assert.equal((await client.runDetail(run.envelope.runId)).timeline.events.length, 12);
    const cancelled = await client.executeCommand({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: 'local-operator', source: 'queue-row',
      family: 'run', type: 'cancel', target: { runId: run.envelope.runId, expectedVersion: run.version } });
    assert.equal(cancelled.state, 'applied');
    const current = context.database.authority.runs.get(run.envelope.runId); assert.ok(current && current.version !== run.version);
    const outputs: unknown[] = [];
    let turns = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), outbound = JSON.stringify(request);
      const last = request.input.at(-1);
      if (last !== undefined && 'type' in last && last.type === 'function_call_output') outputs.push(JSON.parse(last.output));
      const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(outbound)?.[1]; assert.ok(token);
      turns++;
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run', call_id: 'read_run', arguments: JSON.stringify({ run: token, payPath: null }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'The run is cancelled.' }] }];
      return new Response(completedResponseStream(output, request.model, `resp_${String(turns)}`), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    assert.deepEqual(await send(clientDoor(client), { message: 'Explain this run', subjectRef }),
      { state: 'refused', code: 'ASSISTANT_READ_STALE', message: ASSISTANT_FAILURES.ASSISTANT_READ_STALE });
    assert.deepEqual(outputs, [], 'an already-stale selection never discloses the newer row to a tool or provider');
    assert.equal(turns, 0);
  });
});

it('refuses a selected-run revision changed after the provider POST before reading the newer run', async () => {
  await withServedAssistant(async fixture => {
    const { context, transport, origin, clock } = fixture, { run, subjectRef } = seedAssistantReadRun(fixture), client = createDashboardClient({ baseUrl: origin });
    assert.equal((await client.runDetail(run.envelope.runId)).timeline.events.length, 12);
    const outputs: unknown[] = [];
    let turns = 0;
    transport.setResponse(init => {
      if (typeof init.body !== 'string') throw Error('synthetic request body required');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), outbound = JSON.stringify(request);
      const last = request.input.at(-1);
      if (last !== undefined && 'type' in last && last.type === 'function_call_output') outputs.push(JSON.parse(last.output));
      const token = /selected the run (\[\[R1\.g\d+\]\])/u.exec(outbound)?.[1]; assert.ok(token);
      turns++;
      const output = turns === 1 ? [{ type: 'function_call', namespace: 'relay', name: 'read_run', call_id: 'read_run', arguments: JSON.stringify({ run: token, payPath: null }), status: 'completed' }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'The run is cancelled.' }] }];
      const sse = completedResponseStream(output, request.model, `resp_${String(turns)}`);
      if (turns !== 1) return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        assert.equal(turns, 1, 'the selected label was issued and the first provider POST began before the revision changed');
        const cancelled = await client.executeCommand({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: 'local-operator', source: 'queue-row',
          family: 'run', type: 'cancel', target: { runId: run.envelope.runId, expectedVersion: run.version } });
        assert.equal(cancelled.state, 'applied');
        const current = context.database.authority.runs.get(run.envelope.runId); assert.ok(current && current.version !== run.version);
        controller.enqueue(new TextEncoder().encode(sse)); controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    assert.deepEqual(await send(clientDoor(client), { message: 'Explain this run', subjectRef }),
      { state: 'refused', code: 'ASSISTANT_READ_STALE', message: ASSISTANT_FAILURES.ASSISTANT_READ_STALE });
    assert.deepEqual(outputs, [{ error: 'ASSISTANT_READ_STALE', text: ASSISTANT_FAILURES.ASSISTANT_READ_STALE }]);
    assert.equal(turns, 2, 'the tool refuses the stale pin and the loop preserves that refusal');
  });
});

it('serves preference CAS and replay', async () => {
  await withServedAssistant(async ({ context, transport, clock, originalFetch, origin, post, flushLogs, debugRecords }) => {
    const preferenceResponse = await originalFetch(`${origin}/api/v1/assistant/model-preference`);
      assert.equal(preferenceResponse.status, 200);
      assert.equal(preferenceResponse.headers.get('cache-control'), 'no-store');
      const preference = AssistantModelPreferenceViewSchema.parse(await preferenceResponse.json());
      assert.equal(preference.profileId, context.admission.profileBinding.profileId);
      assert.equal(preference.epoch, context.profileEpoch);
      assert.equal(preference.revision, 0);

    const view = AssistantModelPreferenceViewSchema.parse(await (await originalFetch(`${origin}/api/v1/assistant/model-preference`)).json());
      const command = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
        source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
        target: { profileId: view.profileId, epoch: view.epoch, expectedRevision: view.revision },
        payload: { ...view.preference, effort: view.preference.effort === 'light' ? 'medium' : 'light' } };
      const selected = CommandResultSchema.parse(await post('commands', command));
      assert.equal(selected.state, 'applied');
      const changed = AssistantModelPreferenceViewSchema.parse(await (await originalFetch(`${origin}/api/v1/assistant/model-preference`)).json());
      assert.equal(changed.revision, view.revision + 1); assert.deepEqual(changed.preference, command.payload);
      await flushLogs(); const beforeReplay = faultAuthoritySnapshot({ database: context.database, stateRoot: context.admission.stateRoot, debug: debugRecords });
      assert.equal(CommandResultSchema.parse(await post('commands', command)).state, 'already-applied');
      await flushLogs(); assertOnlyLoopStallWrites(context.database, beforeReplay, debugRecords);
      const beforeForeign = transport.calls.length, beforeForeignFault = faultAuthoritySnapshot({ database: context.database, stateRoot: context.admission.stateRoot, debug: debugRecords });
      const foreign = { ...command, commandId: randomUUID(), target: { ...command.target, profileId: randomUUID(), expectedRevision: changed.revision } };
      assert.notEqual(CommandResultSchema.parse(await post('commands', foreign)).state, 'applied');
      assert.equal(transport.calls.length, beforeForeign);
      await flushLogs(); assertHttpFaultOnly({ database: context.database, stateRoot: context.admission.stateRoot, debug: debugRecords }, beforeForeignFault, 1);
      assert.equal(context.database.authority.commands.get(foreign.commandId), undefined); assert.equal(context.database.authority.commandAudits.findByCommand(foreign.commandId), undefined);

  });
});

it('admits no assistant command outside a claimed proposal row or session claim', async () => {
  await withServedAssistant(async ({ context, clock, post }) => {
    const { run } = seedAssistantReadRun({ context, clock });
    const command = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: 'assistant',
      family: 'run', type: 'cancel', target: { runId: run.envelope.runId, expectedVersion: run.version } };
    const kernel = vi.mocked(workerCapacity.createRunWorkerCapacity).mock.calls.at(-1)?.[0].kernel; assert.ok(kernel);
    const unclaimed = { ...command, commandId: randomUUID() };
    assert.throws(() => kernel.execute(unclaimed), /assistant-effect-not-authorized/);
    assert.equal(context.database.authority.commands.get(unclaimed.commandId), undefined);
    assert.equal(context.database.authority.commandAudits.findByCommand(unclaimed.commandId), undefined);
    assert.equal(context.database.authority.runs.get(run.envelope.runId)?.version, run.version);
    assert.equal(CommandResultSchema.parse(await post('commands', command)).state, 'applied');
    assert.equal(context.database.authority.commands.get(command.commandId)?.source, 'dashboard');
  });
});

const SEEDED_GLOBALS = { IS_REACT_ACT_ENVIRONMENT: { value: 'seeded', writable: true, enumerable: false, configurable: true },
  ResizeObserver: { value: class SeededResizeObserver {}, writable: true, enumerable: false, configurable: true } } as const;

it.each([
  { failing: 'the unmount', seeded: true }, { failing: 'the mounted body', seeded: true },
  { failing: 'the unmount', seeded: false }, { failing: 'the mounted body', seeded: false },
])('restores the DOM globals when $failing fails with seeded $seeded', async ({ failing, seeded }) => {
  if (seeded) for (const [key, descriptor] of Object.entries(SEEDED_GLOBALS)) Object.defineProperty(globalThis, key, descriptor);
  try {
    const before = snapshotScopedDomGlobals();
    assert.equal(before.get('IS_REACT_ACT_ENVIRONMENT') !== undefined, seeded);
    await assert.rejects(withScopedDom({ html: '<!doctype html><div id="root"></div>', url: 'http://localhost/', resizeObserver: true }, () => createElement('div'), async ({ root }) => {
      assert.equal(Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'), true);
      assert.notEqual(Reflect.get(globalThis, 'ResizeObserver'), SEEDED_GLOBALS.ResizeObserver.value);
      if (failing === 'the unmount') vi.spyOn(root, 'unmount').mockImplementation(() => { throw new Error('synthetic failure'); });
      else throw new Error('synthetic failure');
    }), /synthetic failure/u);
    assert.deepEqual(snapshotScopedDomGlobals(), before);
    if (seeded) for (const [key, descriptor] of Object.entries(SEEDED_GLOBALS)) assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, key), descriptor);
  } finally {
    for (const key of Object.keys(SEEDED_GLOBALS)) Reflect.deleteProperty(globalThis, key);
  }
});

it("shows the Start run readiness failure and opens no assistant proposal", async () => {
  const reason = "Chromium executable is unavailable.";
  await withServedAssistant(async ({ context, transport, origin }) => {
    transport.setResponse(init => {
      assert.ok(typeof init.body === "string");
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      const output = [{ type: "function_call", namespace: "relay", name: "propose_workflow_start", call_id: "propose", status: "completed",
        arguments: JSON.stringify({ workflow: "separations", entries: ["4502"], dryRun: false }) }];
      return new Response(completedResponseStream(output, request.model, "resp_preflight"), { headers: { "Content-Type": "text/event-stream" } });
    });
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID();
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({ operation: "create", conversationId, title: "Chat" })).state, "saved");
    const response = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({
      conversationId, expectedRevision: 1, messageId: randomUUID(), message: "Start Separations for 4502.",
    }));
    assert.ok(response.kind === "result" && response.result.state === "answered");
    const text = replyText(response.result.reply.parts);
    assert.ok(text.includes(reason));
    assert.doesNotMatch(text, /Reply yes/u);
    assert.equal(context.database.authority.assistantProposals.open(conversationId), undefined);
    const readiness = await client.readPreflight({ workflowId: WorkflowIdSchema.parse("separations") });
    assert.ok(readiness.state === "present");
    assert.equal(readiness.report.results.find(row => row.status === "fail")?.summary, reason);
  }, undefined, input => healthyRuntimePreflightRunners(input).map(runner => runner.check !== "browser.assets" ? runner : {
    ...runner, run: () => Promise.resolve({ check: runner.check, state: "unhealthy", summary: reason, impact: "The browser cannot start." }),
  }));
});

it.each([
  { condition: "worker setup", code: "DUO_READY_CREDENTIAL_REQUIRED", text: "Duo isn't set up. Set it up in Settings." },
  { condition: "Settings restart", code: "PREFLIGHT_SETTINGS_RESTART_REQUIRED", text: "Restart Relay before checking again." },
])("refuses confirmation and new proposals after a $condition failure", async ({ condition, code, text }) => {
  const workflowId = "separations";
  await withServedAssistant(async ({ context, transport, origin, clock }) => {
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID(), authority = context.database.authority;
    const store = authority.assistantProposals;
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({ operation: "create", conversationId, title: "Chat" })).state, "saved");
    let revision = 1;
    const respond = async (message: string) => {
      const response = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({ conversationId, expectedRevision: revision, messageId: randomUUID(), message }));
      assert.ok(response.kind === "result" && response.result.state === "answered" && response.receipt !== undefined, JSON.stringify(response));
      revision = response.receipt.revision;
      return response.result.reply.parts;
    };
    const propose = async () => {
      let calls = 0;
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
        const output = calls++ === 0 ? [{ type: "function_call", namespace: "relay", name: "propose_workflow_start", call_id: "propose", status: "completed",
          arguments: JSON.stringify({ workflow: workflowId, entries: ["4502", "4503"], dryRun: false }) }]
          : [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "The plan is ready for review." }] }];
        return new Response(completedResponseStream(output, request.model, `resp_readiness_${String(calls)}`), { headers: { "Content-Type": "text/event-stream" } });
      });
      return respond("Start Separations for 4502 and 4503.");
    };
    assert.match(replyText(await propose()), /Reply yes/u);
    const opened = store.open(conversationId); assert.ok(opened);
    const envelope = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID };
    if (condition === "worker setup") {
      const planned = await client.executeCommand({ ...envelope, source: "dashboard", family: "worker-browser",
        type: "plan-worker-count", target: { workflowId, expectedVersion: 0 }, payload: { desiredWorkers: 1 } });
      assert.equal(planned.state, "applied");
      const day = await client.dashboardDay(searchPartitionDay(clock.now()));
      const card = day.workerCards.find(worker => worker.workflowId === workflowId);
      assert.ok(card);
      assert.equal(card.stopReason, "setup-refused");
      assert.equal(card.failureCode, code);
    } else {
      const patch = { "browser.headless": { set: false } };
      const current = context.settings.read().record, revision = current.revision + 1;
      const settings = mergeSettingsPatch(current.settings, patch), settingsFingerprint = derivePersistedSettingsFingerprint(settings);
      const command = SettingsCommandRequestSchema.parse({ ...envelope, source: "settings-surface", family: "settings", type: "apply-settings",
        target: { expectedRevision: current.revision }, payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
      const target = { family: "settings", revision }, auditId = randomUUID();
      const { commandId, requestedAt } = command;
      context.database.withAuthorityTransaction(repositories => {
        repositories.commands.assertIdentity(command);
        repositories.commands.insert(command);
        repositories.commandAudits.insert({ auditId, request: command, completedAt: requestedAt,
          result: { state: "applied", commandId, restartRequired: true, settingsRevision: revision, settingsFingerprint, affectedTargets: [target] },
          versionChanges: [{ target, before: current.revision, after: revision }], affectedDependencyIds: [] });
        repositories.settingsCurrent.advance({ revision, settings, settingsFingerprint, commandId, auditId,
          commandFingerprint: deriveSettingsCommandFingerprint(command), committedAt: requestedAt });
      });
      assert.equal(context.settings.read().runtimeStatus.state, "restart-required");
    }

    const failure = { kind: "text", runs: [{ kind: "failure", code, text: "Failed" }, { kind: "plain", text: `: ${text}` }] };
    transport.setResponse(() => { throw new Error("Typed yes must not call the model"); });
    assert.deepEqual(await respond("yes"), [failure]);
    const answered = store.read(opened.snapshot.id); assert.ok(answered);
    assert.equal(answered.lifecycle.state, "answered");
    assert.deepEqual(answered.rows.map(row => row.result), Array.from({ length: 2 }, () => ({ state: "refused", code, commandId: null })));
    const blocked = await propose();
    assert.deepEqual(blocked.at(-1), failure);
    assert.doesNotMatch(replyText(blocked), /Reply yes/u);
    assert.equal(store.open(conversationId), undefined);
    assert.deepEqual(authority.runs.listByWorkflow(workflowId), []);
  }, { spawn: request => {
    const child = new ScriptedWorkerChild(7003, request, { ready: false, exitOnStop: true, reply: () => ({ state: "done", result: null }) });
    setImmediate(() => { child.emit({ kind: "worker-setup-refused", code: "DUO_READY_CREDENTIAL_REQUIRED" }); child.exit(1, null); });
    return child;
  } });
});
